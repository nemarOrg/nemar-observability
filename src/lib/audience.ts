export type AudienceSourceStatus = "available" | "partial" | "unconfigured" | "unavailable";

export interface AudienceCoverage {
  start: string;
  end: string;
}

export interface CountryRow {
  label: string;
  value: number;
}

export const UMAMI_EVENT_NAMES = [
  "citation_click",
  "viewer_open",
  "viewer_interaction",
  "upload_started",
  "upload_completed",
  "download_dialog_open",
  "download_command_copy",
  "compute_command_copy",
  "discover_search",
  "docs_open",
  "ai_overview_shown",
  "ai_follow_up",
  "ai_mode_on",
  "ai_mode_off",
] as const;

export type UmamiEventName = (typeof UMAMI_EVENT_NAMES)[number];

/**
 * The first complete UTC day of an event added after `UMAMI_EVENTS_COVERAGE_START`
 * was verified. Website 0.2.51 added these nine and reached production on
 * 2026-12-10, so 2026-12-11 is their expected first whole day. Before it Umami
 * answers zero for them, which would read as measured; they are reported as not
 * covered.
 *
 * Unlike `UMAMI_EVENTS_COVERAGE_START`, this date was set ahead of verification.
 * After 2026-12-12, confirm in Umami that each of the nine has non-zero counts on
 * 2026-12-11, and move an event's date to its first verified whole day if not.
 * The nemar-umami pusher (`push/push-section.sh`) carries the same 2026-12-11 as
 * the coverage start of these series: a second copy to keep in step.
 */
export const UMAMI_EVENT_FIRST_DAY: Partial<Record<UmamiEventName, string>> = {
  download_dialog_open: "2026-12-11",
  download_command_copy: "2026-12-11",
  compute_command_copy: "2026-12-11",
  discover_search: "2026-12-11",
  docs_open: "2026-12-11",
  ai_overview_shown: "2026-12-11",
  ai_follow_up: "2026-12-11",
  ai_mode_on: "2026-12-11",
  ai_mode_off: "2026-12-11",
};

export interface UmamiEventMetric {
  name: UmamiEventName;
  events: number | null;
  visitors: number | null;
  /**
   * The days this event was measured over: the report's coverage, or later
   * for an event that began later. Null when the event covers none of the
   * range (not yet tracked), so its values are unknown, never zero.
   */
  coverage: AudienceCoverage | null;
}

export interface UmamiEventReport {
  status: AudienceSourceStatus;
  coverage: AudienceCoverage | null;
  metrics: UmamiEventMetric[];
  note?: string;
}

export function emptyUmamiEventReport(
  status: AudienceSourceStatus,
  note: string,
  coverage: AudienceCoverage | null = null,
): UmamiEventReport {
  return {
    status,
    coverage,
    metrics: UMAMI_EVENT_NAMES.map((name) => ({
      name,
      events: null,
      visitors: null,
      coverage: null,
    })),
    note,
  };
}

export interface AudienceResponse {
  start: string;
  end: string;
  observed_at: string;
  /**
   * Umami country eligibility for the requested range. Each source's
   * country_coverage is authoritative for that source's map rows.
   */
  country_breakdown_scope: "completed_days" | "in_progress_day" | "future_day";
  umami: {
    status: AudienceSourceStatus;
    coverage: AudienceCoverage | null;
    country_coverage: AudienceCoverage | null;
    visitors: number | null;
    /** Unique sessions over country_coverage: the map's total. */
    country_visitors: number | null;
    visits: number | null;
    pageviews: number | null;
    event_metrics: UmamiEventReport;
    countries: CountryRow[];
    suppressed_small_countries: boolean;
    note?: string;
  };
  cloudflare: {
    status: AudienceSourceStatus;
    coverage: AudienceCoverage | null;
    country_coverage: AudienceCoverage | null;
    country_requests: number | null;
    requests: number | null;
    countries: CountryRow[];
    suppressed_small_countries: boolean;
    note?: string;
  };
}

export interface CountrySummary {
  countries: CountryRow[];
  suppressedSmallCountries: boolean;
  omittedUnreportedCountries: boolean;
}

/** Apply the public small-cell rule after combining duplicate source labels. */
export function summarizeCountries(rows: readonly CountryRow[]): CountrySummary {
  const totals = new Map<string, number>();
  let omittedUnreportedCountries = false;

  for (const row of rows) {
    if (!Number.isFinite(row.value) || row.value < 0) continue;
    if (row.value === 0) continue;
    const label = row.label.trim();
    if (!label) {
      omittedUnreportedCountries = true;
      continue;
    }
    totals.set(label, (totals.get(label) ?? 0) + row.value);
  }

  const countries: CountryRow[] = [];
  let smallTotal = 0;
  for (const [label, value] of totals) {
    if (value >= 10) countries.push({ label, value });
    else if (value > 0) smallTotal += value;
  }

  if (smallTotal >= 10) countries.push({ label: "Other / withheld", value: smallTotal });
  countries.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));

  return {
    countries,
    suppressedSmallCountries: smallTotal > 0,
    omittedUnreportedCountries,
  };
}

/** Suppress each UTC day's small cells before adding reportable rows by label. */
export function summarizeDailyCountryRows(
  days: readonly { countries: readonly CountryRow[] }[],
): CountrySummary {
  const totals = new Map<string, number>();
  let suppressedSmallCountries = false;
  let omittedUnreportedCountries = false;

  for (const day of days) {
    const summary = summarizeCountries(day.countries);
    suppressedSmallCountries ||= summary.suppressedSmallCountries;
    omittedUnreportedCountries ||= summary.omittedUnreportedCountries;
    for (const row of summary.countries) {
      totals.set(row.label, (totals.get(row.label) ?? 0) + row.value);
    }
  }

  return {
    countries: [...totals.entries()]
      .map(([label, value]) => ({ label, value }))
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label)),
    suppressedSmallCountries,
    omittedUnreportedCountries,
  };
}
