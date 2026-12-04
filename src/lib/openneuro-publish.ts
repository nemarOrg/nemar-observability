// The "OpenNeuro mirror" section: time to publish and availability of NEMAR's
// OpenNeuro mirrors, public aggregates only (nemar-cli epic #2713, #2718).
//
// The rules are nemar-cli's, reproduced here because this Worker reads nemar-db
// and imports no nemar-cli code. Source: nemarOrg/nemar-cli
// `backend/src/services/publish-metrics.ts` (`computePublishMetrics` with
// `publicOnly`, `clockStartMs`, `scanBetween`, `quantile`) and the shapes in
// `shared/contract/publish-metrics.ts`, as of commit 9812751d. The tables are
// nemar-cli migration 0179 (`openneuro_snapshot_times`,
// `openneuro_discovery_scans`, `dataset_availability`). A change to the rule
// there must be made here too.
//
// - The clock starts at the snapshot's OpenNeuro `created`, or at its
//   `first_seen_at` only when a recorded discovery scan between the two did not
//   return it (the dataset came into scope late).
// - First imports only: the snapshot is the tag the mirror's first version records.
// - The backlog (snapshots created before the first scan that recorded times)
//   is its own count, never in the median or the 90th percentile.
// - Unknown is never zero: a missing snapshot row, a missing `created`, or a
//   publication before the clock started is counted as unknown, and a median
//   over nothing is null.
//
// Until nemar-cli's release puts those tables in production, the section says
// "not yet available": a state, never an error and never zero.

import {
  type Metric,
  type OpenNeuroMirror,
  type OpenNeuroMirrorDay,
  type Section,
  metric,
} from "./schema";
import { SYSTEM_USER_ID } from "./sql";

export const PUBLISH_TARGET_HOURS = 24;
export const PUBLISH_FAST_HOURS = 6;
export const PUBLISH_WINDOW_DAYS = 30;
export const AVAILABILITY_LOW_PCT = 0.9;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** A managed OpenNeuro mirror that is public now (nemar-cli's MIRROR_WHERE plus `publicOnly`). */
const PUBLIC_MIRROR_WHERE = `d.source = 'openneuro' AND d.source_id IS NOT NULL
     AND d.owner_user_id != ${SYSTEM_USER_ID}
     AND d.withdrawn_at IS NULL
     AND (d.is_sandbox = 0 OR d.is_sandbox IS NULL)
     AND d.visibility = 'public'`;

const FIRST_VERSION_ID = `(SELECT fv.id FROM dataset_versions fv
       WHERE fv.dataset_id = d.dataset_id
       ORDER BY fv.created_at ASC, fv.id ASC LIMIT 1)`;

/** Read with the columns that have existed for long: never "not yet available". */
export const PUBLIC_MIRROR_COUNT_SQL = `SELECT COUNT(*) AS n FROM datasets d WHERE ${PUBLIC_MIRROR_WHERE}`;

export const MIRRORS_SQL = `SELECT d.source_id,
       (SELECT v.source_version FROM dataset_versions v WHERE v.id = ${FIRST_VERSION_ID}) AS first_tag,
       (SELECT MIN(pr.approved_at) FROM publication_requests pr
         WHERE pr.dataset_id = d.dataset_id AND pr.status = 'published') AS approved_at
  FROM datasets d
 WHERE ${PUBLIC_MIRROR_WHERE}`;

export const SNAPSHOTS_SQL =
  "SELECT source_id, tag, created_at, first_seen_at FROM openneuro_snapshot_times";

export const SCANS_SQL = "SELECT scanned_at FROM openneuro_discovery_scans ORDER BY scanned_at ASC";

export const AVAILABILITY_SQL = `SELECT a.complete, a.pct_bytes, a.generated_at
  FROM datasets d
  LEFT JOIN dataset_availability a ON a.dataset_id = d.dataset_id
 WHERE ${PUBLIC_MIRROR_WHERE}`;

interface SnapshotRow {
  source_id: string;
  tag: string;
  created_at: string | null;
  first_seen_at: string | null;
}

interface MirrorRow {
  source_id: string;
  first_tag: string | null;
  approved_at: string | null;
}

interface AvailabilityRow {
  complete: number | null;
  pct_bytes: number | null;
  generated_at: string | null;
}

/**
 * Does this error say a table or column the release adds is missing? Only the
 * three release tables, or a column of `dataset_availability` (aliased `a.` in
 * AVAILABILITY_SQL), qualify. Asked only of the statements that read them:
 * a schema error anywhere else (a column of `datasets` or `publication_requests`)
 * is drift in nemar-db, and must surface as a section error.
 */
export function isReleaseSchemaMissing(err: unknown): boolean {
  return /no such (table: (openneuro_snapshot_times|openneuro_discovery_scans|dataset_availability)\b|column: a\.)/i.test(
    err instanceof Error ? err.message : String(err),
  );
}

/** A marker: the statement read a release table that is not there yet. */
const NOT_YET = Symbol("not yet available");

/** Read a release table; its absence is NOT_YET, every other error is thrown. */
async function releaseRows<T>(db: D1Database, sql: string): Promise<T[] | typeof NOT_YET> {
  try {
    return rows(await db.prepare(sql).all<T>());
  } catch (err) {
    if (isReleaseSchemaMissing(err)) return NOT_YET;
    throw err;
  }
}

/** nemar-cli `parseSqliteUtc`: SQLite `datetime()` text or ISO 8601, read as UTC. */
export function parseSqliteUtc(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const iso = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const ms = Date.parse(iso.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** Is there a recorded scan at or after `from` and before `to`? `scans` ascending. */
export function scanBetween(scans: readonly number[], from: number, to: number): boolean {
  let lo = 0;
  let hi = scans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((scans[mid] as number) < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < scans.length && (scans[lo] as number) < to;
}

/** When a snapshot's clock started; null when `created` is unknown. */
export function clockStartMs(
  row: SnapshotRow | undefined,
  scans: readonly number[],
): number | null {
  if (!row) return null;
  const created = parseSqliteUtc(row.created_at);
  if (created === null) return null;
  const seen = parseSqliteUtc(row.first_seen_at);
  if (seen === null || seen <= created) return created;
  return scanBetween(scans, created, seen) ? seen : created;
}

/** The q-quantile of ascending `sorted` by linear interpolation; null for an empty list. */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

function round2(n: number | null): number | null {
  return n === null ? null : Math.round(n * 100) / 100;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function rows<T>(res: D1Result<T>): T[] {
  // D1 can answer success with null results; reading that as an empty fleet would report zeros.
  if (!res.results) throw new Error("openneuro mirror: D1 returned no results");
  return res.results;
}

/**
 * The figures over the mirrors that are public now, or `not_yet_available`
 * when nemar-db does not hold the release's tables yet. Any other failure
 * throws, so the section is reported under `section_errors`.
 */
export async function computeOpenNeuroMirror(db: D1Database, now: Date): Promise<OpenNeuroMirror> {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - PUBLISH_WINDOW_DAYS * DAY_MS;

  // MIRRORS_SQL reads only tables that predate the release: any error there is thrown.
  const [mirrors, snapshotRows, scanRows, availRows] = await Promise.all([
    db
      .prepare(MIRRORS_SQL)
      .all<MirrorRow>()
      .then((r) => rows(r)),
    releaseRows<SnapshotRow>(db, SNAPSHOTS_SQL),
    releaseRows<{ scanned_at: string }>(db, SCANS_SQL),
    releaseRows<AvailabilityRow>(db, AVAILABILITY_SQL),
  ]);
  if (snapshotRows === NOT_YET || scanRows === NOT_YET || availRows === NOT_YET) {
    return { state: "not_yet_available" };
  }

  const scans = scanRows
    .map((r) => parseSqliteUtc(r.scanned_at))
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b);

  const snapshots = new Map<string, SnapshotRow[]>();
  let epochMs: number | null = null;
  for (const row of snapshotRows) {
    const list = snapshots.get(row.source_id) ?? [];
    list.push(row);
    snapshots.set(row.source_id, list);
    const seen = parseSqliteUtc(row.first_seen_at);
    if (seen !== null && (epochMs === null || seen < epochMs)) epochMs = seen;
  }
  const isBacklog = (row: SnapshotRow): boolean => {
    const created = parseSqliteUtc(row.created_at);
    // Before any scan recorded a time, everything is backlog.
    return epochMs === null || (created !== null && created < epochMs);
  };

  // One point per UTC day the window touches, so the days add up to the headline.
  const daily: OpenNeuroMirrorDay[] = [];
  const dayIndex = new Map<string, number>();
  const dayHours: number[][] = [];
  for (let t = Date.parse(`${utcDay(windowStartMs)}T00:00:00Z`); t <= nowMs; t += DAY_MS) {
    const date = utcDay(t);
    dayIndex.set(date, daily.length);
    daily.push({
      date,
      under_6h: 0,
      "6h_to_24h": 0,
      over_24h: 0,
      unknown: 0,
      backlog: 0,
      median_hours: null,
    });
    dayHours.push([]);
  }

  const buckets = { under_6h: 0, "6h_to_24h": 0, over_24h: 0, unknown: 0 };
  const hours: number[] = [];
  let backlogPublished = 0;
  for (const m of mirrors) {
    const approved = parseSqliteUtc(m.approved_at);
    if (approved === null || approved < windowStartMs) continue;
    // An approval stamped after `now` (clock skew) is counted on the last day, as nemar-cli counts it.
    const i = dayIndex.get(utcDay(approved)) ?? daily.length - 1;
    const day = daily[i] as OpenNeuroMirrorDay;
    const row =
      m.first_tag === null
        ? undefined
        : snapshots.get(m.source_id)?.find((s) => s.tag === m.first_tag);
    const start = clockStartMs(row, scans);
    if (row && start !== null && isBacklog(row)) {
      backlogPublished++;
      day.backlog++;
      continue;
    }
    // A publication before its clock started cannot be a time to publish: unknown, not zero.
    if (start === null || approved < start) {
      buckets.unknown++;
      day.unknown++;
      continue;
    }
    const h = (approved - start) / HOUR_MS;
    hours.push(h);
    (dayHours[i] as number[]).push(h);
    const bucket =
      h < PUBLISH_FAST_HOURS ? "under_6h" : h <= PUBLISH_TARGET_HOURS ? "6h_to_24h" : "over_24h";
    buckets[bucket]++;
    day[bucket]++;
  }
  hours.sort((a, b) => a - b);
  daily.forEach((day, i) => {
    const sorted = (dayHours[i] as number[]).sort((a, b) => a - b);
    day.median_hours = round2(quantile(sorted, 0.5));
  });

  const availability = {
    mirrors: availRows.length,
    complete: 0,
    under_90_pct: 0,
    incomplete_90_pct_or_more: 0,
    unknown: 0,
    generated_at_age_hours: { median: null as number | null, oldest: null as number | null },
  };
  const ages: number[] = [];
  for (const r of availRows) {
    const generated = parseSqliteUtc(r.generated_at);
    if (generated !== null) ages.push(Math.max(0, (nowMs - generated) / HOUR_MS));
    if (r.complete === 1) availability.complete++;
    else if (r.complete === null || r.pct_bytes === null) availability.unknown++;
    else if (r.pct_bytes < AVAILABILITY_LOW_PCT) availability.under_90_pct++;
    else availability.incomplete_90_pct_or_more++;
  }
  ages.sort((a, b) => a - b);
  availability.generated_at_age_hours = {
    median: round2(quantile(ages, 0.5)),
    oldest: round2(ages.length === 0 ? null : (ages[ages.length - 1] as number)),
  };

  return {
    state: "available",
    window_days: PUBLISH_WINDOW_DAYS,
    target_hours: PUBLISH_TARGET_HOURS,
    measured_since: epochMs === null ? null : new Date(epochMs).toISOString(),
    time_to_publish: {
      buckets,
      median_hours: round2(quantile(hours, 0.5)),
      p90_hours: round2(quantile(hours, 0.9)),
      backlog_published: backlogPublished,
    },
    daily,
    availability,
  };
}

/**
 * The section: the payload, plus headline metrics for generic consumers and
 * the history endpoint. A figure that is unknown gets no metric at all, since
 * a metric's value is a number and would read as zero.
 */
export async function openNeuroMirrorSection(db: D1Database, now: string): Promise<Section> {
  const countRow = await db.prepare(PUBLIC_MIRROR_COUNT_SQL).first<{ n: number }>();
  if (!countRow) throw new Error("openneuro mirror: the mirror count returned no row");
  const figures = await computeOpenNeuroMirror(db, new Date(now));
  const metrics: Metric[] = [
    metric({
      key: "openneuro_mirror.public",
      label: "Public OpenNeuro mirrors",
      value: countRow.n,
      unit: "datasets",
      severity: "info",
      hint: "OpenNeuro datasets NEMAR mirrors that are public now",
    }),
  ];
  if (figures.state === "available") {
    const b = figures.time_to_publish.buckets;
    const timed = b.under_6h + b["6h_to_24h"] + b.over_24h;
    metrics.push(
      metric({
        key: "openneuro_mirror.within_target",
        label: "Published within 24 hours",
        value: b.under_6h + b["6h_to_24h"],
        total: timed,
        unit: "datasets",
        severity: "ok",
        hint: "First imports published in the last 30 days within 24 hours of their OpenNeuro snapshot, of those whose time is known",
      }),
      metric({
        key: "openneuro_mirror.over_target",
        label: "Published after 24 hours",
        value: b.over_24h,
        unit: "datasets",
        severity: b.over_24h > 0 ? "warn" : "ok",
      }),
      metric({
        key: "openneuro_mirror.unknown_time",
        label: "Time to publish unknown",
        value: b.unknown,
        unit: "datasets",
        severity: "info",
      }),
    );
    for (const [key, label, value] of [
      ["median_hours", "Median time to publish", figures.time_to_publish.median_hours],
      ["p90_hours", "90th percentile time to publish", figures.time_to_publish.p90_hours],
    ] as const) {
      if (value !== null) {
        metrics.push(
          metric({ key: `openneuro_mirror.${key}`, label, value, unit: "hours", severity: "info" }),
        );
      }
    }
    const a = figures.availability;
    // Complete over the mirrors whose availability was measured: an unknown mirror is neither
    // complete nor incomplete, so it stays out of the total (nemar-cli ADR 0054), as on the
    // website's status card. Without a measured mirror the total is 0, which reads as no share.
    const measured = Math.max(0, a.mirrors - a.unknown);
    metrics.push(
      metric({
        key: "openneuro_mirror.complete",
        label: "Complete",
        value: a.complete,
        total: measured,
        unit: "datasets",
        severity: "info",
        hint: "Public mirrors whose files are all present on NEMAR, of those whose availability was measured",
      }),
      metric({
        key: "openneuro_mirror.under_90_pct",
        label: "Under 90 percent present",
        value: a.under_90_pct,
        unit: "datasets",
        severity: a.under_90_pct > 0 ? "warn" : "ok",
      }),
      metric({
        key: "openneuro_mirror.availability_unknown",
        label: "Availability unknown",
        value: a.unknown,
        unit: "datasets",
        severity: "info",
      }),
    );
  }
  return {
    key: "openneuro_mirror",
    label: "OpenNeuro mirror",
    source: "nemar-cli",
    updated_at: now,
    metrics,
    openneuro_mirror: figures,
  };
}
