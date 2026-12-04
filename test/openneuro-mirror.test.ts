// The OpenNeuro mirror section (nemar-cli #2718): time to publish and
// availability, computed from a real SQLite engine behind the D1 adapter, and
// drawn by the real dashboard page in a real DOM (happy-dom) against the real
// Worker. No mocks: the tables are nemar-db's own DDL, the rows are the cases
// nemar-cli's rule distinguishes.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import worker from "../src/index";
import { computeOpenNeuroMirror, openNeuroMirrorSection } from "../src/lib/openneuro-publish";
import { SectionIngestSchema, SectionSchema } from "../src/lib/schema";
import { renderDashboardPage } from "../src/routes/ui";
import type { Bindings } from "../src/types";
import { asD1 } from "./helpers/d1";
import { MIGRATIONS } from "./helpers/migrations";

// The part of nemar-db's datasets, dataset_versions and publication_requests
// the section reads (nemar-cli migrations 0001, 0005, 0060, 0104).
const NEMAR_DB_DDL = [
  `CREATE TABLE datasets (
    dataset_id TEXT PRIMARY KEY,
    owner_user_id INTEGER NOT NULL,
    source TEXT,
    source_id TEXT,
    status TEXT,
    visibility TEXT,
    is_sandbox INTEGER DEFAULT 0,
    withdrawn_at TEXT
  )`,
  `CREATE TABLE dataset_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    source_version TEXT
  )`,
  `CREATE TABLE publication_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_id TEXT NOT NULL,
    status TEXT NOT NULL,
    approved_at TEXT
  )`,
];

// nemar-cli backend/src/db/migrations/0179_publish_metrics.sql, verbatim DDL.
const MIGRATION_0179 = [
  `CREATE TABLE IF NOT EXISTS openneuro_snapshot_times (
    source_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT,
    first_seen_at TEXT,
    PRIMARY KEY (source_id, tag)
  )`,
  `CREATE TABLE IF NOT EXISTS openneuro_discovery_scans (
    scanned_at TEXT NOT NULL PRIMARY KEY,
    in_scope INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS openneuro_snapshot_backfill_attempts (
    source_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (source_id, tag)
  )`,
  `CREATE TABLE IF NOT EXISTS dataset_availability (
    dataset_id TEXT NOT NULL PRIMARY KEY,
    version TEXT,
    complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
    pct_bytes REAL,
    files_present INTEGER NOT NULL,
    files_declared INTEGER NOT NULL,
    generated_at TEXT NOT NULL
  )`,
];

const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** SQLite `datetime()` text, the shape `approved_at` is written in. */
const sqliteUtc = (ms: number) => iso(ms).slice(0, 19).replace("T", " ");

interface Mirror {
  id: string;
  visibility?: string;
  sandbox?: number;
  withdrawn?: boolean;
  /** The snapshot row of the first version's tag; undefined means no row. */
  snapshot?: { created: number | null; firstSeen: number | null };
  approved?: number;
  availability?: { complete: 0 | 1; pct: number | null; generatedAgoHours: number };
}

/**
 * The cases, relative to `now`. Times to publish of the timed ones: 3 h, 10 h,
 * 48 h and 20 h, so the median is 15 h and the 90th percentile 39.6 h.
 */
function cases(now: number): { mirrors: Mirror[]; scans: number[]; extra: [string, number][] } {
  const day = (d: number, h = 0) => now - d * 24 * H + h * H;
  return {
    // A recorded scan between ds002's `created` and `first_seen_at`: it came into scope late.
    scans: [day(15), day(7, 12)],
    // An unpublished source seen earliest: the first scan that recorded times.
    extra: [["ds099", day(13)]],
    mirrors: [
      // First seen an hour late, no scan in between: the clock starts at `created`. 3 h.
      {
        id: "ds001",
        snapshot: { created: day(8), firstSeen: day(8, 1) },
        approved: day(8, 3),
        availability: { complete: 1, pct: 1, generatedAgoHours: 2 },
      },
      // Came into scope late (a scan in between missed it): clock at first_seen. 10 h, not 34 h.
      {
        id: "ds002",
        snapshot: { created: day(7), firstSeen: day(6) },
        approved: day(6, 10),
        availability: { complete: 0, pct: 0.5, generatedAgoHours: 10 },
      },
      // 48 h.
      {
        id: "ds003",
        snapshot: { created: day(5), firstSeen: day(5, 0.5) },
        approved: day(3),
        availability: { complete: 0, pct: 0.95, generatedAgoHours: 4 },
      },
      // Backfilled row (no first_seen): clock at created. 20 h.
      {
        id: "ds004",
        snapshot: { created: day(4), firstSeen: null },
        approved: day(4, 20),
        availability: { complete: 0, pct: null, generatedAgoHours: 6 },
      },
      // No snapshot row: unknown.
      { id: "ds005", approved: day(2) },
      // Upstream gave no `created`: unknown.
      { id: "ds006", snapshot: { created: null, firstSeen: day(3) }, approved: day(2) },
      // Created before the first recording scan: backlog, counted, never timed.
      { id: "ds007", snapshot: { created: day(60), firstSeen: null }, approved: day(5) },
      // Published before its clock started: unknown, not zero or negative.
      { id: "ds008", snapshot: { created: day(3), firstSeen: day(3) }, approved: day(4, 12) },
      // Private now: left out of every public figure.
      {
        id: "ds009",
        visibility: "private",
        snapshot: { created: day(2), firstSeen: day(2) },
        approved: day(2, 1),
        availability: { complete: 1, pct: 1, generatedAgoHours: 1 },
      },
      // Published before the window: a public mirror, but not in the time figures.
      { id: "ds010", snapshot: { created: day(41), firstSeen: null }, approved: day(40) },
      // Withdrawn and sandbox rows are not mirrors.
      {
        id: "ds011",
        withdrawn: true,
        snapshot: { created: day(2), firstSeen: day(2) },
        approved: day(2, 1),
      },
      {
        id: "ds012",
        sandbox: 1,
        snapshot: { created: day(2), firstSeen: day(2) },
        approved: day(2, 1),
      },
    ],
  };
}

function nemarDb(now: number, withRelease: boolean): Database {
  const engine = new Database(":memory:");
  for (const ddl of NEMAR_DB_DDL) engine.run(ddl);
  if (withRelease) for (const ddl of MIGRATION_0179) engine.run(ddl);
  const { mirrors, scans, extra } = cases(now);
  for (const m of mirrors) {
    const datasetId = m.id.replace("ds", "on");
    engine
      .query("INSERT INTO datasets VALUES (?, 1, 'openneuro', ?, 'active', ?, ?, ?)")
      .run(
        datasetId,
        m.id,
        m.visibility ?? "public",
        m.sandbox ?? 0,
        m.withdrawn ? sqliteUtc(now - H) : null,
      );
    engine
      .query(
        "INSERT INTO dataset_versions (dataset_id, created_at, source_version) VALUES (?, ?, '1.0.0')",
      )
      .run(datasetId, sqliteUtc(now - 70 * 24 * H));
    // A later version (a re-pull) never moves the first version's tag.
    engine
      .query(
        "INSERT INTO dataset_versions (dataset_id, created_at, source_version) VALUES (?, ?, '2.0.0')",
      )
      .run(datasetId, sqliteUtc(now - H));
    if (m.approved !== undefined) {
      engine
        .query(
          "INSERT INTO publication_requests (dataset_id, status, approved_at) VALUES (?, 'published', ?)",
        )
        .run(datasetId, sqliteUtc(m.approved));
    }
    if (!withRelease) continue;
    if (m.snapshot) {
      engine
        .query("INSERT INTO openneuro_snapshot_times VALUES (?, '1.0.0', ?, ?)")
        .run(
          m.id,
          m.snapshot.created === null ? null : iso(m.snapshot.created),
          m.snapshot.firstSeen === null ? null : iso(m.snapshot.firstSeen),
        );
    }
    if (m.availability) {
      engine
        .query("INSERT INTO dataset_availability VALUES (?, '1.0.0', ?, ?, 1, 1, ?)")
        .run(
          datasetId,
          m.availability.complete,
          m.availability.pct,
          iso(now - m.availability.generatedAgoHours * H),
        );
    }
  }
  if (withRelease) {
    for (const [sourceId, seen] of extra) {
      engine
        .query("INSERT INTO openneuro_snapshot_times VALUES (?, '1.0.0', ?, ?)")
        .run(sourceId, iso(seen - H), iso(seen));
    }
    for (const at of scans) {
      engine.query("INSERT INTO openneuro_discovery_scans VALUES (?, 1)").run(iso(at));
    }
  }
  return engine;
}

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const engines: Database[] = [];
function db(withRelease: boolean, now = NOW): D1Database {
  const engine = nemarDb(now, withRelease);
  engines.push(engine);
  return asD1(engine);
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

describe("OpenNeuro mirror figures", () => {
  test("a nemar-db without the release's tables is not yet available, never zero", async () => {
    const section = await openNeuroMirrorSection(db(false), iso(NOW));
    expect(section.openneuro_mirror).toEqual({ state: "not_yet_available" });
    // Only the mirror count, which the old columns answer; no time or availability figure.
    expect(section.metrics.map((m) => [m.key, m.value])).toEqual([["openneuro_mirror.public", 9]]);
    expect(SectionSchema.parse(section)).toEqual(section);
  });

  test("a missing column of dataset_availability is also not yet available", async () => {
    const engine = nemarDb(NOW, true);
    engines.push(engine);
    engine.run("ALTER TABLE dataset_availability DROP COLUMN pct_bytes");
    expect(await computeOpenNeuroMirror(asD1(engine), new Date(NOW))).toEqual({
      state: "not_yet_available",
    });
  });

  // Only the release's own tables can be "not yet": everything else is a section error.
  const rejects = async (change: (engine: Database) => void, message: RegExp) => {
    const engine = nemarDb(NOW, true);
    engines.push(engine);
    change(engine);
    await expect(computeOpenNeuroMirror(asD1(engine), new Date(NOW))).rejects.toThrow(message);
  };

  test("a real non-schema error in a release statement is an error, not a state", async () => {
    await rejects((engine) => {
      engine.run("DROP TABLE openneuro_discovery_scans");
      // abs() of the smallest 64-bit integer is SQLite's own integer overflow, at read time.
      engine.run(
        "CREATE VIEW openneuro_discovery_scans AS SELECT abs(-9223372036854775807 - 1) AS scanned_at",
      );
    }, /integer overflow/);
  });

  test("a missing publication_requests.approved_at is an error, not a state", async () => {
    await rejects(
      (engine) => engine.run("ALTER TABLE publication_requests DROP COLUMN approved_at"),
      /no such column: pr\.approved_at/,
    );
  });

  test("a missing column of a snapshot table, not aliased a., is an error", async () => {
    await rejects(
      (engine) => engine.run("ALTER TABLE openneuro_snapshot_times DROP COLUMN first_seen_at"),
      /no such column: first_seen_at/,
    );
  });

  test("with no nemar-db tables at all, the section fails", async () => {
    const engine = new Database(":memory:");
    engines.push(engine);
    await expect(openNeuroMirrorSection(asD1(engine), iso(NOW))).rejects.toThrow(/no such table/);
  });

  test("a seeded nemar-db gives nemar-cli's buckets, median and 90th percentile", async () => {
    const figures = await computeOpenNeuroMirror(db(true), new Date(NOW));
    if (figures.state !== "available") throw new Error("expected figures");
    expect(figures.time_to_publish).toEqual({
      buckets: { under_6h: 1, "6h_to_24h": 2, over_24h: 1, unknown: 3 },
      median_hours: 15,
      p90_hours: 39.6,
      backlog_published: 1,
    });
    expect(figures.measured_since).toBe(iso(NOW - 13 * 24 * H));
    expect(figures.availability).toEqual({
      mirrors: 9,
      complete: 1,
      under_90_pct: 1,
      incomplete_90_pct_or_more: 1,
      unknown: 6,
      generated_at_age_hours: { median: 5, oldest: 10 },
    });
  });

  test("the trend has one point per UTC day of the window, adding up to the headline", async () => {
    const figures = await computeOpenNeuroMirror(db(true), new Date(NOW));
    if (figures.state !== "available") throw new Error("expected figures");
    const days = figures.daily;
    expect(days).toHaveLength(31);
    expect(days[0]?.date).toBe("2026-11-03");
    expect(days.at(-1)?.date).toBe("2026-12-03");
    const sum = (k: "under_6h" | "6h_to_24h" | "over_24h" | "unknown" | "backlog") =>
      days.reduce((n, d) => n + d[k], 0);
    expect({
      under_6h: sum("under_6h"),
      "6h_to_24h": sum("6h_to_24h"),
      over_24h: sum("over_24h"),
      unknown: sum("unknown"),
    }).toEqual(figures.time_to_publish.buckets);
    expect(sum("backlog")).toBe(1);
    const byDate = Object.fromEntries(days.map((d) => [d.date, d]));
    // ds003 (48 h), ds004 (20 h) and ds008 (unknown) were all published on Nov 30.
    expect(byDate["2026-11-30"]).toMatchObject({
      "6h_to_24h": 1,
      over_24h: 1,
      unknown: 1,
      median_hours: 34,
    });
    // ds005 and ds006, unknown only: the day's median is unknown, not zero.
    expect(byDate["2026-12-01"]).toMatchObject({ unknown: 2, median_hours: null });
    expect(byDate["2026-11-20"]?.median_hours).toBeNull();
  });

  test("the section's metrics carry no dataset identifier and no unknown as zero", async () => {
    const section = await openNeuroMirrorSection(db(true), iso(NOW));
    expect(JSON.stringify(section)).not.toMatch(/\b(ds|on)0\d{5}\b/);
    const values = Object.fromEntries(section.metrics.map((m) => [m.key, [m.value, m.total]]));
    expect(values).toEqual({
      "openneuro_mirror.public": [9, undefined],
      "openneuro_mirror.within_target": [3, 4],
      "openneuro_mirror.over_target": [1, undefined],
      "openneuro_mirror.unknown_time": [3, undefined],
      "openneuro_mirror.median_hours": [15, undefined],
      "openneuro_mirror.p90_hours": [39.6, undefined],
      // Over the 3 measured mirrors, not the 9: the 6 unknown are neither complete nor not.
      "openneuro_mirror.complete": [1, 3],
      "openneuro_mirror.under_90_pct": [1, undefined],
      "openneuro_mirror.availability_unknown": [6, undefined],
    });
    expect(SectionSchema.parse(section)).toEqual(section);
  });

  test("before any recorded scan, every first import is backlog and the median is unknown", async () => {
    const engine = nemarDb(NOW, true);
    engines.push(engine);
    engine.run("UPDATE openneuro_snapshot_times SET first_seen_at = NULL");
    const figures = await computeOpenNeuroMirror(asD1(engine), new Date(NOW));
    if (figures.state !== "available") throw new Error("expected figures");
    expect(figures.measured_since).toBeNull();
    expect(figures.time_to_publish.median_hours).toBeNull();
    expect(figures.time_to_publish.p90_hours).toBeNull();
    // ds005 has no row at all: still unknown, not backlog.
    expect(figures.time_to_publish.buckets.unknown).toBe(2);
  });

  test("a pushed section cannot carry the payload", () => {
    const parsed = SectionIngestSchema.parse({
      key: "pipeline",
      label: "Pipeline",
      source: "pipeline",
      metrics: [{ key: "pipeline.n", label: "N", value: 1 }],
      openneuro_mirror: { state: "not_yet_available" },
    });
    expect("openneuro_mirror" in parsed).toBe(false);
  });
});

// ---------- the card, drawn by the real page ----------
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ORIGIN = "https://dashboard.nemar.org";
const windows: Window[] = [];
afterEach(async () => {
  for (const w of windows.splice(0)) await w.happyDOM.close();
});

async function openPage(
  withRelease: boolean,
  prepare?: (engine: Database) => void,
  // Rewrites the snapshot the page reads, to reach a branch the database alone cannot.
  rewrite?: (snapshot: { sections: { key: string; openneuro_mirror?: unknown }[] }) => void,
) {
  const obs = new Database(":memory:");
  engines.push(obs);
  for (const migration of MIGRATIONS) obs.run(migration);
  // The snapshot is computed on the fly at the real time, so the cases are too.
  const nemar = nemarDb(Date.now(), withRelease);
  engines.push(nemar);
  prepare?.(nemar);
  const env = { OBS_DB: asD1(obs), NEMAR_DB: asD1(nemar) } as unknown as Bindings;
  const window = new Window({
    url: `${ORIGIN}/observability`,
    settings: { enableJavaScriptEvaluation: true } as never,
  });
  windows.push(window);
  const errors: string[] = [];
  window.addEventListener("error", (event) =>
    errors.push(String((event as unknown as { error?: unknown }).error)),
  );
  (window as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
    const response = await worker.fetch(new Request(new URL(String(input), ORIGIN).href), env, ctx);
    let body = await response.text();
    if (rewrite && /\/api\/snapshot(\?|$)/.test(String(input))) {
      const snapshot = JSON.parse(body);
      rewrite(snapshot);
      body = JSON.stringify(snapshot);
    }
    return new window.Response(body, {
      status: response.status,
      headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
    });
  };
  window.document.write(renderDashboardPage());
  const node = () => window.document.getElementById("card-openneuro_mirror");
  const start = Date.now();
  while (!node()) {
    if (Date.now() - start > 8000) throw new Error("timed out waiting for the mirror card");
    await Bun.sleep(20);
  }
  const card = node() as unknown as HTMLElement;
  // Each row's own label and figure, without the About popovers between them.
  const rows = Object.fromEntries(
    Array.from(card.querySelectorAll(".health-row")).map((row) => [
      row.querySelector(".health-label > span")?.textContent ?? "",
      row.querySelector(".health-value strong")?.textContent ?? "",
    ]),
  );
  const firstDay = card.querySelector(".data-table tbody tr th")?.textContent ?? "";
  return { text: card.textContent ?? "", rows, firstDay, errors };
}

describe("OpenNeuro mirror card", () => {
  test("before the release it says not yet available, and shows no zero", async () => {
    const { text, rows, errors } = await openPage(false);
    expect(errors).toEqual([]);
    expect(text).toContain("Time to publish and availability are not yet available.");
    expect(rows).toEqual({ "Public OpenNeuro mirrors": "9" });
    expect(text).not.toMatch(/\b0\b/);
  });

  test("after it, the card shows the buckets, median, 90th percentile and availability", async () => {
    const { text, rows, errors } = await openPage(true);
    expect(errors).toEqual([]);
    expect(text).toContain("Time to publish, last 30 days");
    expect(text).not.toContain("not yet available");
    expect(rows).toEqual({
      Median: "15 h",
      "90th percentile": "40 h",
      "Within 6 hours": "1",
      "6 to 24 hours": "2",
      "Over 24 hours": "1",
      "Time unknown": "3",
      "Backlog published": "1",
      "Public OpenNeuro mirrors": "9",
      Complete: "33.3%",
      "90 percent or more present": "1",
      "Under 90 percent present": "1",
      "Availability unknown": "6",
    });
  });

  test("the complete share is over the measured mirrors, with that coverage beside it", async () => {
    const { text, rows } = await openPage(true);
    expect(rows.Complete).toBe("33.3%");
    expect(text).toContain("3 of 9 measured");
  });

  test("with no mirror measured, complete is Unknown, never 0%", async () => {
    const { text, rows, errors } = await openPage(true, (engine) =>
      engine.run("DELETE FROM dataset_availability"),
    );
    expect(errors).toEqual([]);
    expect(rows.Complete).toBe("Unknown");
    expect(text).toContain("0 of 9 measured");
    expect(text).not.toMatch(/\b0(\.0)?%/);
  });

  test("over a thousand mirrors it prints the website's strings: 99.5% and 1,005 of 1,105 measured", async () => {
    const { text, rows, errors } = await openPage(true, (engine) => {
      // 1,096 more public mirrors: 999 complete, 2 under 90 percent, 1 at 95 percent and 94 with no
      // report, on top of the seeded 9 (1 complete, 1 under, 1 at 90 or more, 6 unknown).
      const insert = engine.query(
        "INSERT INTO datasets VALUES (?, 1, 'openneuro', ?, 'active', 'public', 0, NULL)",
      );
      const report = engine.query(
        "INSERT INTO dataset_availability VALUES (?, '1.0.0', ?, ?, 1, 1, ?)",
      );
      const at = iso(Date.now() - H);
      for (let i = 0; i < 1096; i++) {
        const n = String(500000 + i);
        insert.run(`on${n}`, `ds${n}`);
        if (i < 999) report.run(`on${n}`, 1, 1, at);
        else if (i < 1001) report.run(`on${n}`, 0, 0.5, at);
        else if (i < 1002) report.run(`on${n}`, 0, 0.95, at);
      }
    });
    expect(errors).toEqual([]);
    expect(rows.Complete).toBe("99.5%");
    expect(text).toContain("1,005 of 1,105 measured");
  });

  test("the generic fallback card says Unknown for a complete share with nothing measured", async () => {
    const { text, rows, errors } = await openPage(
      true,
      (engine) => engine.run("DELETE FROM dataset_availability"),
      (snapshot) => {
        const mirror = snapshot.sections.find((s) => s.key === "openneuro_mirror");
        if (!mirror) throw new Error("no mirror section in the snapshot");
        // A payload this card cannot draw: the generic health card is drawn instead.
        mirror.openneuro_mirror = undefined;
      },
    );
    expect(errors).toEqual([]);
    // The generic card, not the mirror card: no time-to-publish heading.
    expect(text).not.toContain("Time to publish, last");
    expect(rows.Complete).toBe("Unknown");
  });

  test("before any recorded scan, it says nothing is timed yet", async () => {
    const { text, rows, errors } = await openPage(true, (engine) =>
      engine.run("UPDATE openneuro_snapshot_times SET first_seen_at = NULL"),
    );
    expect(errors).toEqual([]);
    expect(text).toContain(
      "No discovery scan has recorded snapshot times yet, so first imports so far are backlog or unknown, and none is timed.",
    );
    expect(rows.Median).toBe("Unknown");
  });

  test("the window's first day is labeled partial in the table", async () => {
    const { firstDay } = await openPage(true);
    expect(firstDay).toMatch(/ \(partial\)$/);
  });
});
