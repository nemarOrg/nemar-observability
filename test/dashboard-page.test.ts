// Runs the real dashboard page in a real DOM (happy-dom) against the real
// Worker: the page's own script, the real router and API handlers, and a real
// SQLite store behind the D1 surface. Requests the page makes are handed to
// the Worker in process instead of over a socket; nothing in the page or the
// API is replaced. Some tests shape transport only: one holds an answer back to
// make it arrive late, one returns HTTP errors to exercise Try again, and the
// website map test answers /audience with captured live responses.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import worker from "../src/index";
import { saveDailySeries } from "../src/lib/store";
import { renderDashboardPage } from "../src/routes/ui";
import type { Bindings } from "../src/types";
import audienceDay from "./fixtures/audience-day-2026-09-29-to-2026-09-29.json";
import audienceWeek from "./fixtures/audience-week-2026-09-23-to-2026-09-29.json";
import timeseries from "./fixtures/timeseries-2026-07-01-to-2026-09-28.json";
import { asD1 } from "./helpers/d1";
import { MIGRATIONS } from "./helpers/migrations";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ORIGIN = "https://dashboard.nemar.org";

const open: { window: Window; engine: Database }[] = [];
afterEach(async () => {
  for (const page of open.splice(0)) {
    await page.window.happyDOM.close();
    page.engine.close();
  }
});

// An observability store as a fresh deploy has it: migrated, nothing else.
// With seed, it also holds the captured live egress series.
async function store(
  seed: boolean,
  throughDay?: string,
  prepare?: (db: D1Database) => Promise<void>,
) {
  const engine = new Database(":memory:");
  for (const migration of MIGRATIONS) engine.run(migration);
  const db = asD1(engine);
  if (throughDay) {
    // An egress series that reaches the given day, so the page can be shown a
    // series that is up to date.
    const first = new Date(Date.parse(`${throughDay}T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await saveDailySeries(
      db,
      "egress",
      "aws-s3-cloudwatch",
      [
        {
          key: "s3_bytes_downloaded",
          label: "S3 bytes downloaded",
          unit: "bytes",
          aggregation: "sum",
          timezone: "UTC",
          coverage_start: first,
          coverage_end: throughDay,
          freshness_after_hours: 36,
          points: [
            { date: first, value: 1_000_000_000_000 },
            { date: throughDay, value: 2_000_000_000_000 },
          ],
        },
      ],
      new Date().toISOString(),
    );
  } else if (seed) {
    const s = timeseries.response.series[0];
    await saveDailySeries(
      db,
      s.section,
      s.source,
      [
        {
          key: s.key,
          label: s.label,
          unit: s.unit as "bytes",
          aggregation: "sum",
          timezone: "UTC",
          coverage_start: s.coverage_start,
          coverage_end: s.coverage_end,
          freshness_after_hours: s.freshness_after_hours,
          points: s.points,
        },
      ],
      s.updated_at,
    );
  }
  if (prepare) await prepare(db);
  return { engine, db };
}

type Route = (request: Request, env: Bindings) => Promise<Response>;
const direct: Route = (request, env) => worker.fetch(request, env, ctx);

async function openPage(
  seed: boolean,
  route: Route = direct,
  throughDay?: string,
  prepare?: (db: D1Database) => Promise<void>,
) {
  const { engine, db } = await store(seed, throughDay, prepare);
  // No NEMAR_DB and no analytics tokens: catalog sections fail for real and
  // the network edge and website analytics report themselves unconfigured.
  const env = { OBS_DB: db } as unknown as Bindings;
  const window = new Window({
    url: `${ORIGIN}/observability`,
    settings: { enableJavaScriptEvaluation: true } as never,
  });
  open.push({ window, engine });
  const errors: string[] = [];
  window.addEventListener("error", (event) =>
    errors.push(String((event as unknown as { error?: unknown }).error)),
  );
  window.addEventListener("unhandledrejection", (event) =>
    errors.push(`unhandled: ${String((event as unknown as { reason?: unknown }).reason)}`),
  );
  (window as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
    const response = await route(new Request(new URL(String(input), ORIGIN).href), env);
    return new window.Response(await response.text(), {
      status: response.status,
      headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
    });
  };
  window.document.write(renderDashboardPage());
  return { window, document: window.document, errors };
}

async function until(check: () => boolean, what: string, ms = 4000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
const text = (doc: Window["document"], id: string) => doc.getElementById(id)?.textContent ?? "";
const busy = (doc: Window["document"], id: string) =>
  doc.getElementById(id)?.getAttribute("aria-busy") === "true";

describe("dashboard page in a real DOM", () => {
  test("a fresh deploy with no data shows every state without a script error", async () => {
    const { document, errors } = await openPage(false);
    await until(
      () => !busy(document, "all-time") && !busy(document, "kpis"),
      "the overview to settle",
    );
    await until(
      () => text(document, "health-meta").includes("Not in this snapshot"),
      "the snapshot line",
    );
    expect(errors).toEqual([]);
    const strip = text(document, "all-time");
    expect(strip).toContain("Public datasetsUnavailable");
    expect(strip).toContain("Data servedNot recorded");
    expect(strip).not.toMatch(/(^|[^\d.])0 B/);
    expect(text(document, "kpis")).toContain("Not measured");
    // Section errors are named in plain words, not raw keys.
    expect(text(document, "health-meta")).toContain("Datasets, Dataset sizes, Archives");
    for (const id of ["series", "audience", "geography", "catalog", "sections"])
      expect(busy(document, id)).toBe(false);
  });

  test("reported daily usage fills the all-time strip from its first day", async () => {
    const { document, errors } = await openPage(true);
    await until(
      () => text(document, "all-time").includes("Since Aug 1, 2026"),
      "the lifetime total",
    );
    expect(errors).toEqual([]);
    expect(text(document, "all-time")).toContain("Data served394.9 TB");
  });

  test("an older answer that arrives late does not replace a newer range", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heldStart = "";
    const route: Route = async (request, env) => {
      const url = new URL(request.url);
      // Hold back the first audience answer (the default 30 days).
      if (url.pathname.endsWith("/audience") && !heldStart) {
        heldStart = url.searchParams.get("start") ?? "";
        await held;
      }
      return direct(request, env);
    };
    const { window, document, errors } = await openPage(false, route);
    await until(() => heldStart !== "", "the first audience request");
    (document.querySelector('[data-range="7"]') as unknown as { click(): void }).click();
    const sevenDays = document.getElementById("range-summary")?.textContent ?? "";
    await until(() => text(document, "geography").includes("Requests"), "the 7-day map");
    const chip = () => document.querySelector(".geography-period")?.textContent ?? "";
    const afterNewer = chip();
    release();
    await Bun.sleep(200);
    await window.happyDOM.waitUntilComplete();
    expect(errors).toEqual([]);
    expect(chip()).toBe(afterNewer);
    expect(chip()).toContain(sevenDays.replace(" (UTC)", ""));
  });

  test("a failed load offers Try again, which recovers without a stuck skeleton", async () => {
    // Two failures: the boot's archive request, then the range's own request
    // (the page retries once on its own when the archive did not load).
    let failures = 2;
    const route: Route = async (request, env) => {
      if (new URL(request.url).pathname.endsWith("/timeseries") && failures > 0) {
        failures--;
        return new Response(JSON.stringify({ error: "Service unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return direct(request, env);
    };
    const { document, errors } = await openPage(true, route);
    await until(
      () => text(document, "series").includes("Could not load daily usage"),
      "the load error",
    );
    expect(text(document, "series")).toContain("Service unavailable.");
    expect(text(document, "all-time")).toContain("Daily usage did not load.");
    (document.querySelector("#series .button") as unknown as { click(): void }).click();
    await until(() => !text(document, "series").includes("Could not load"), "the retry");
    await until(() => !busy(document, "series"), "the series to settle");
    expect(errors).toEqual([]);
    expect(text(document, "series")).not.toContain("Could not load");
  });

  // The website map covers the selected range's completed days in one answer,
  // with no separate day request. The answer is the captured live week, with the
  // captured day's country rows standing in for the range's (the server now
  // queries countries over the range; this checks the page draws what it gets).
  test("the website map shows the selected range, labeled by its coverage", async () => {
    const week = JSON.parse(JSON.stringify(audienceWeek.response));
    week.country_breakdown_scope = "completed_days";
    week.umami.countries = audienceDay.response.umami.countries;
    week.umami.country_coverage = week.umami.coverage;
    week.umami.country_visitors = week.umami.visitors;
    const requested: string[] = [];
    const route: Route = async (request, env) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/audience")) return direct(request, env);
      requested.push(`${url.searchParams.get("start")}..${url.searchParams.get("end")}`);
      return new Response(JSON.stringify(week), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { document, errors } = await openPage(false, route);
    const sources = () =>
      Array.from(document.querySelectorAll(".geography-source")) as unknown as {
        textContent: string;
        disabled: boolean;
        click(): void;
      }[];
    await until(
      () => sources().some((b) => b.textContent.includes("Website sessions") && !b.disabled),
      "the website source to enable",
    );
    // Each source says how many days its map covers: 7 for the edge, 2 for the
    // website (analytics began Sep 28), so the map opens on requests.
    const website = sources().find((b) => b.textContent.includes("Website sessions"));
    expect(website?.textContent).toContain("2 days");
    expect(sources()[0].textContent).toContain("7 days");
    expect(sources()[0].textContent).toContain("Requests");
    website?.click();
    await until(
      () => (document.querySelector(".geography-period")?.textContent ?? "").includes("Sep 28"),
      "the website map period",
    );
    expect(text(document, "geography")).toContain("Anonymous unique sessions");
    expect(text(document, "geography")).toContain("789");
    expect(text(document, "geography")).toContain("United States");
    // Only whole ranges (and their prior periods) are asked for, never a lone day.
    expect(requested.every((r) => r.split("..")[0] !== r.split("..")[1])).toBe(true);
    expect(errors).toEqual([]);
  });

  test("the page opens on day 0, the first day a daily series reported", async () => {
    const { document, errors } = await openPage(true);
    await until(
      () => (document.getElementById("range-summary")?.textContent ?? "").includes("Aug 1"),
      "the day 0 range",
    );
    const day0 = document.querySelector('[data-range="day0"]') as unknown as {
      disabled: boolean;
      textContent: string;
      getAttribute(name: string): string | null;
    };
    expect(day0.disabled).toBe(false);
    expect(day0.getAttribute("aria-pressed")).toBe("true");
    expect(day0.textContent).toContain("Aug 1");
    await until(() => text(document, "data-timeline").includes("Day 0 is"), "the timeline");
    expect(text(document, "data-timeline")).toContain("Data served");
    expect(errors).toEqual([]);
  });

  // The Umami pusher sends page views and one series per event (event_<name>)
  // in the website section; the store lists them by key, so an event added
  // later (ai_follow_up) comes before page views and the older events.
  test("website event series are labeled, ordered, and dated by the earliest", async () => {
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const series = (key: string, label: string, from: number) => ({
      key,
      label,
      unit: "count" as const,
      aggregation: "sum" as const,
      timezone: "UTC" as const,
      coverage_start: day(from),
      coverage_end: day(-1),
      freshness_after_hours: 36,
      points: [
        { date: day(from), value: 5 },
        { date: day(-1), value: 7 },
      ],
    });
    const { document, errors } = await openPage(false, direct, undefined, (db) =>
      saveDailySeries(
        db,
        "website",
        "umami",
        [
          series("event_ai_follow_up", "ai follow up", -5),
          series("event_citation_click", "citation click", -20),
          series("pageviews", "Umami pageviews", -20),
        ],
        new Date().toISOString(),
      ),
    );
    await until(() => document.querySelectorAll("#series .measure-title").length === 3, "charts");
    const titles = Array.from(document.querySelectorAll("#series .measure-title")).map(
      (h) => h.textContent,
    );
    expect(titles).toEqual(["Page views", "Citation lookups", "AI follow-ups"]);
    await until(() => text(document, "data-timeline").includes("Day 0 is"), "the timeline");
    const marks = Array.from(document.querySelectorAll("#data-timeline .timeline-mark")).map(
      (m) => [
        m.querySelector(".timeline-label")?.textContent,
        m.querySelector(".timeline-date")?.textContent,
      ],
    );
    const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
    const first = new Date(`${day(-20)}T00:00:00Z`);
    expect(marks[0]).toEqual(["Website", `${months[first.getUTCMonth()]} ${first.getUTCDate()}`]);
    expect(errors).toEqual([]);
  });

  test("boot asks for the archive once and draws day 0 from it", async () => {
    let timeseriesRequests = 0;
    const route: Route = async (request, env) => {
      if (new URL(request.url).pathname.endsWith("/timeseries")) timeseriesRequests++;
      return direct(request, env);
    };
    const { document, errors } = await openPage(true, route);
    await until(
      () => !busy(document, "series") && text(document, "series").includes("Data served"),
      "the charts",
    );
    expect(timeseriesRequests).toBe(1);
    expect(errors).toEqual([]);
  });

  test("a range picked while the archive loads is kept", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    const route: Route = async (request, env) => {
      if (new URL(request.url).pathname.endsWith("/timeseries") && !asked) {
        asked = true;
        await held;
      }
      return direct(request, env);
    };
    const { window, document, errors } = await openPage(true, route);
    await until(() => asked, "the archive request");
    const seven = document.querySelector('[data-range="7"]') as unknown as {
      click(): void;
      getAttribute(n: string): string | null;
    };
    seven.click();
    release();
    await Bun.sleep(200);
    await window.happyDOM.waitUntilComplete();
    expect(seven.getAttribute("aria-pressed")).toBe("true");
    expect(
      (
        document.querySelector('[data-range="day0"]') as unknown as {
          getAttribute(n: string): string | null;
        }
      ).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(errors).toEqual([]);
  });

  test("tabs show one group at a time and follow the address", async () => {
    const { window, document, errors } = await openPage(false);
    const active = () =>
      Array.from(document.querySelectorAll("main > section.is-active-tab")).map(
        (s) => (s as unknown as { id: string }).id,
      );
    // The page opens on Overview: the headline band and the trends.
    expect(active()).toEqual(["overview", "trends"]);
    const tabLink = (id: string) =>
      document.querySelector(`.section-nav a[href="#${id}"]`) as unknown as {
        click(): void;
        getAttribute(n: string): string | null;
      };
    tabLink("reach").click();
    expect(active()).toEqual(["reach"]);
    expect(tabLink("reach").getAttribute("aria-current")).toBe("page");
    expect(window.location.hash).toBe("#reach");
    // An address naming the hours explorer's view opens the Catalog tab.
    window.location.hash = "#hours=EEG:16";
    await until(() => active()[0] === "datasets", "the catalog tab");
    expect(document.body.dataset.tab).toBe("datasets");
    expect(errors).toEqual([]);
  });

  test("the date inputs cannot be set past today", async () => {
    const { document } = await openPage(false);
    const today = new Date().toISOString().slice(0, 10);
    for (const id of ["range-start", "range-end"]) {
      expect((document.getElementById(id) as unknown as { max: string }).max).toBe(today);
    }
  });

  // The signal viewer tab: first-party use from website analytics, and the
  // third-party embed loads as coming soon (still recorded, not yet drawn).
  describe("the signal viewer tab", () => {
    const viewerRoute = (eventMetrics: unknown, asked: string[]): Route => {
      const week = JSON.parse(JSON.stringify(audienceWeek.response));
      if (eventMetrics) week.umami.event_metrics = eventMetrics;
      return async (request, env) => {
        const url = new URL(request.url);
        asked.push(url.pathname);
        if (!url.pathname.endsWith("/audience")) return direct(request, env);
        return new Response(JSON.stringify(week), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
    };

    test("is the last tab, and shows embeds as coming soon without asking for them", async () => {
      const html = renderDashboardPage();
      const nav = html.slice(html.indexOf('<nav class="section-nav"'));
      expect(nav.indexOf('href="#pipelines"')).toBeLessThan(nav.indexOf('href="#viewer"'));
      const viewer = html.slice(html.indexOf('<section id="viewer"'), html.indexOf("</main>"));
      expect(viewer).toContain("Embedded on other sites");
      expect(viewer).toContain("Coming soon");
      const asked: string[] = [];
      const { document, errors } = await openPage(false, viewerRoute(null, asked));
      await until(
        () => text(document, "viewer-first").includes("On nemar.org"),
        "the first-party card",
      );
      expect(asked.some((p) => p.endsWith("/embeds"))).toBe(false);
      expect(errors).toEqual([]);
    });

    test("without verified event tracking it says unknown, never zero", async () => {
      const { document, errors } = await openPage(false, viewerRoute(null, []));
      await until(
        () => text(document, "viewer-first").includes("On nemar.org"),
        "the first-party card",
      );
      expect(text(document, "viewer-first")).toContain("unknown, not zero");
      expect(text(document, "viewer-first")).not.toMatch(/Viewer opens\s*0/);
      expect(errors).toEqual([]);
    });

    test("the Usage tab shows citation lookups and uploads in their own card", async () => {
      const metrics = {
        status: "available",
        coverage: { start: "2026-09-29", end: "2026-09-29" },
        metrics: [
          { name: "citation_click", events: 31, visitors: 22 },
          { name: "upload_started", events: 4, visitors: 3 },
          { name: "upload_completed", events: 0, visitors: 0 },
        ],
        note: "",
      };
      const { document, errors } = await openPage(false, viewerRoute(metrics, []));
      await until(() => text(document, "audience").includes("Actions on nemar.org"), "the card");
      const shown = text(document, "audience");
      expect(shown).toContain("Citation lookups31");
      expect(shown).toContain("Uploads started4");
      // A measured zero is a zero; an event the source did not report is unknown.
      expect(shown).toContain("Uploads completed0");
      expect(shown).toMatch(/Viewer opens\s*Unknown/);
      expect(errors).toEqual([]);
    });

    // The events website 0.2.51 added are tracked from Dec 11: over a range
    // before it they are not yet tracked, never zero, and over a range across
    // it they are labeled by their own first day.
    const added = (coverage: { start: string; end: string } | null) =>
      [
        "download_dialog_open",
        "download_command_copy",
        "compute_command_copy",
        "discover_search",
        "docs_open",
        "ai_overview_shown",
        "ai_follow_up",
        "ai_mode_on",
        "ai_mode_off",
      ].map((name) =>
        coverage
          ? { name, events: 3, visitors: 2, coverage }
          : { name, events: null, visitors: null, coverage: null },
      );
    const tableRows = (doc: Window["document"]) =>
      Array.from(doc.querySelectorAll("#audience .data-table tbody tr")).map((row) =>
        Array.from(row.children).map((cell) => cell.textContent),
      );

    test("the events table groups every event and says which are not yet tracked", async () => {
      const covered = { start: "2026-12-01", end: "2026-12-07" };
      const metrics = {
        status: "available",
        coverage: covered,
        metrics: [
          { name: "citation_click", events: 31, visitors: 22, coverage: covered },
          ...added(null),
        ],
        note: "",
      };
      const { document, errors } = await openPage(false, viewerRoute(metrics, []));
      await until(() => text(document, "audience").includes("Actions on nemar.org"), "the card");
      const rows = tableRows(document);
      expect(rows.filter((r) => r.length === 1).map((r) => r[0])).toEqual([
        "Citations and uploads",
        "Signal viewer",
        "Downloads and compute",
        "Search and documentation",
        "AI search",
      ]);
      // Each group heads its own tbody, so it labels a row group, not columns.
      const groupHeads = Array.from(
        document.querySelectorAll("#audience .data-table tr.group-row th"),
      );
      expect(groupHeads).toHaveLength(5);
      for (const head of groupHeads) {
        expect(head.getAttribute("scope")).toBe("rowgroup");
        expect(head.getAttribute("colspan")).toBe("3");
      }
      const row = (label: string) => rows.find((r) => r[0] === label);
      expect(row("Citation lookups")).toEqual(["Citation lookups", "31", "22"]);
      for (const label of [
        "Download dialog opens",
        "Download command copies",
        "Compute command copies",
        "Discover searches",
        "Docs links opened",
        "AI overviews shown",
        "AI follow-ups",
        "AI Mode turned on",
        "AI Mode turned off",
      ]) {
        expect(row(label)).toEqual([label, "Not yet tracked", "Not yet tracked"]);
      }
      expect(errors).toEqual([]);
    });

    // The same table drawn from the real /audience route, the Worker querying a
    // local HTTP server that stands in for Umami (as in the audience tests).
    // The page opens on the last 30 days, so what the added events show depends
    // on where today falls against their first day, 2026-12-11.
    test("the events table from the real audience route", async () => {
      const umami = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname.endsWith("/daterange")) {
            return Response.json({
              startAt: Date.parse("2026-09-28T00:00:00Z"),
              endAt: Date.now(),
            });
          }
          if (url.pathname.endsWith("/events/stats")) {
            return Response.json({ data: { events: 3, visitors: 2 } });
          }
          if (url.pathname.endsWith("/stats")) {
            return Response.json({ visitors: 40, visits: 44, pageviews: 90 });
          }
          if (url.pathname.endsWith("/metrics")) return Response.json([]);
          return new Response("not found", { status: 404 });
        },
      });
      try {
        // Requests still in flight when the test ends would fail against a
        // stopped stand-in and redraw a closed page, so they are counted and
        // waited for before the stand-in stops.
        let inFlight = 0;
        const route: Route = async (request, env) => {
          inFlight++;
          try {
            return await worker.fetch(
              request,
              {
                ...env,
                UMAMI_BASE_URL: `http://localhost:${umami.port}`,
                UMAMI_WEBSITE_ID: "site-1",
                UMAMI_API_KEY: "key-1",
                UMAMI_EVENTS_COVERAGE_START: "2026-09-29",
              } as Bindings,
              ctx,
            );
          } finally {
            inFlight--;
          }
        };
        const { document, errors } = await openPage(false, route);
        await until(() => tableRows(document).length > 0, "the events table");
        const start = (document.getElementById("range-start") as unknown as { value: string })
          .value;
        const end = (document.getElementById("range-end") as unknown as { value: string }).value;
        const rows = tableRows(document);
        expect(rows).toContainEqual(["Citation lookups", "3", "2"]);
        const discover = rows.find((r) => r[0]?.startsWith("Discover searches"));
        if (end < "2026-12-11") {
          expect(discover).toEqual(["Discover searches", "Not yet tracked", "Not yet tracked"]);
        } else if (start < "2026-12-11") {
          expect(discover).toEqual(["Discover searches (since Dec 11)", "3", "2"]);
        } else {
          expect(discover).toEqual(["Discover searches", "3", "2"]);
        }
        await Bun.sleep(50);
        await until(() => inFlight === 0, "the page's requests to finish");
        expect(errors).toEqual([]);
      } finally {
        umami.stop(true);
      }
    });

    test("an event added during the range is labeled by its first day", async () => {
      const covered = { start: "2026-12-08", end: "2026-12-14" };
      const metrics = {
        status: "available",
        coverage: covered,
        metrics: [
          { name: "citation_click", events: 31, visitors: 22, coverage: covered },
          ...added({ start: "2026-12-11", end: "2026-12-14" }),
        ],
        note: "",
      };
      const { document, errors } = await openPage(false, viewerRoute(metrics, []));
      await until(() => text(document, "audience").includes("Actions on nemar.org"), "the card");
      const rows = tableRows(document);
      expect(rows).toContainEqual(["Citation lookups", "31", "22"]);
      expect(rows).toContainEqual(["Discover searches (since Dec 11)", "3", "2"]);
      expect(rows).toContainEqual(["AI Mode turned off (since Dec 11)", "3", "2"]);
      expect(errors).toEqual([]);
    });

    test("with event metrics it shows opens and interactions, and their sessions", async () => {
      const metrics = {
        status: "available",
        coverage: { start: "2026-09-29", end: "2026-09-29" },
        metrics: [
          { name: "viewer_open", events: 412, visitors: 157 },
          { name: "viewer_interaction", events: 2380, visitors: 96 },
        ],
        note: "",
      };
      const { document, errors } = await openPage(false, viewerRoute(metrics, []));
      await until(() => text(document, "viewer-first").includes("Viewer opens"), "the figures");
      const shown = text(document, "viewer-first");
      expect(shown).toContain("Viewer opens412");
      expect(shown).toContain("Sessions that opened it157");
      expect(shown).toContain("Interactions2,380");
      expect(shown).toContain("Sessions that interacted96");
      expect(errors).toEqual([]);
    });
  });

  test("with no stored series the page opens on the last 30 days", async () => {
    const { document, errors } = await openPage(false);
    await until(
      () =>
        (
          document.querySelector('[data-range="30"]') as unknown as {
            getAttribute(n: string): string | null;
          }
        ).getAttribute("aria-pressed") === "true",
      "the 30-day fallback",
    );
    const day0 = document.querySelector('[data-range="day0"]') as unknown as { disabled: boolean };
    expect(day0.disabled).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe("the catch-up pill on a usage card", () => {
  const pill = (document: Window["document"]) =>
    Array.from(document.querySelectorAll("#series .badge")).map((b) => b.textContent ?? "");

  test("shows when a closed day is missing, naming the last day", async () => {
    // The captured series ends long before yesterday.
    const last = timeseries.response.series[0].latest_observation_date;
    const label = new Date(`${last}T00:00:00Z`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const { document, errors } = await openPage(true);
    await until(() => document.querySelector("#series .measure-head") !== null, "the series card");
    expect(pill(document)).toContain(`Through ${label}`);
    expect(errors).toEqual([]);
  });

  test("is absent when the series reaches yesterday", async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const { document, errors } = await openPage(false, direct, yesterday);
    await until(() => document.querySelector("#series .measure-head") !== null, "the series card");
    expect(pill(document).filter((t) => t.includes("Through"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});
