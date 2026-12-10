// Website events added after the verified event start (the nine of website
// 0.2.51, first whole day 2026-12-11) are measured from their own first day.
// Umami answers zero for an event before it existed, so a range before that
// day must report those events as not covered (null), never as zero, and must
// not even ask for them. This runs the real /audience route against a real
// local HTTP server standing in for Umami and records the event queries it
// actually receives.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker from "../src/index";
import { UMAMI_EVENT_FIRST_DAY, UMAMI_EVENT_NAMES } from "../src/lib/audience";
import { resetUmamiLivenessCache } from "../src/lib/umami";
import type { Bindings } from "../src/types";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const ORIGINAL = [
  "citation_click",
  "viewer_open",
  "viewer_interaction",
  "upload_started",
  "upload_completed",
];
const ADDED = [
  "download_dialog_open",
  "download_command_copy",
  "compute_command_copy",
  "discover_search",
  "docs_open",
  "ai_overview_shown",
  "ai_follow_up",
  "ai_mode_on",
  "ai_mode_off",
];

let server: ReturnType<typeof Bun.serve>;
let eventQueries: { event: string; startAt: string; endAt: string }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/daterange")) {
        return Response.json({
          startAt: Date.parse("2026-09-28T00:00:00Z"),
          endAt: Date.parse("2026-12-20T12:00:00Z"),
        });
      }
      if (url.pathname.endsWith("/events/stats")) {
        eventQueries.push({
          event: url.searchParams.get("event") ?? "",
          startAt: url.searchParams.get("startAt") ?? "",
          endAt: url.searchParams.get("endAt") ?? "",
        });
        // Umami answers zero for an event name it has never recorded.
        return Response.json({ data: { events: 0, visitors: 0 } });
      }
      if (url.pathname.endsWith("/stats")) {
        return Response.json({ visitors: 40, visits: 44, pageviews: 90 });
      }
      if (url.pathname.endsWith("/metrics")) return Response.json([]);
      return new Response("not found", { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  eventQueries = [];
  resetUmamiLivenessCache();
});

type EventReport = {
  status: string;
  coverage: { start: string; end: string } | null;
  metrics: {
    name: string;
    events: number | null;
    visitors: number | null;
    coverage: { start: string; end: string } | null;
  }[];
  note?: string;
};

async function events(start: string, end: string): Promise<EventReport> {
  const env = {
    UMAMI_BASE_URL: `http://localhost:${server.port}`,
    UMAMI_WEBSITE_ID: "site-1",
    UMAMI_API_KEY: "key-1",
    UMAMI_EVENTS_COVERAGE_START: "2026-09-29",
  } as unknown as Bindings;
  const res = await worker.fetch(
    new Request(`https://x/observability/api/audience?start=${start}&end=${end}`),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { umami: { event_metrics: EventReport } }).umami.event_metrics;
}

const iso = (at: string) => new Date(Number(at)).toISOString();
const byName = (report: EventReport) => new Map(report.metrics.map((m) => [m.name, m]));

describe("events added in website 0.2.51 are measured from 2026-12-11", () => {
  test("the event list holds the original five and the nine added, each added one from Dec 11", () => {
    expect([...UMAMI_EVENT_NAMES]).toEqual([...ORIGINAL, ...ADDED]);
    for (const name of ADDED) {
      expect(UMAMI_EVENT_FIRST_DAY[name as keyof typeof UMAMI_EVENT_FIRST_DAY]).toBe("2026-12-11");
    }
    for (const name of ORIGINAL) {
      expect(UMAMI_EVENT_FIRST_DAY[name as keyof typeof UMAMI_EVENT_FIRST_DAY]).toBeUndefined();
    }
  });

  // A first day that is not a real ISO day would parse to NaN and silently
  // drop the clamp; one before the verified start would claim coverage the
  // production configuration never verified.
  test("every first day is a real ISO day on or after the production coverage start", async () => {
    const config = Bun.TOML.parse(
      await Bun.file(new URL("../wrangler.toml", import.meta.url)).text(),
    ) as { vars: Record<string, string> };
    const verifiedStart = config.vars.UMAMI_EVENTS_COVERAGE_START;
    expect(verifiedStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const days = Object.values(UMAMI_EVENT_FIRST_DAY);
    expect(days.length).toBeGreaterThan(0);
    for (const day of days) {
      const at = Date.parse(`${day}T00:00:00.000Z`);
      expect(Number.isNaN(at)).toBe(false);
      expect(new Date(at).toISOString().slice(0, 10)).toBe(day as string);
      expect((day as string) >= verifiedStart).toBe(true);
    }
  });

  test("a range before Dec 11: the added events are not asked for and are unknown, not zero", async () => {
    const report = await events("2026-12-01", "2026-12-07");
    expect(eventQueries.map((q) => q.event).sort()).toEqual([...ORIGINAL].sort());
    const metrics = byName(report);
    for (const name of ADDED) {
      expect(metrics.get(name)).toEqual({ name, events: null, visitors: null, coverage: null });
    }
    for (const name of ORIGINAL) {
      expect(metrics.get(name)).toEqual({
        name,
        events: 0,
        visitors: 0,
        coverage: { start: "2026-12-01", end: "2026-12-07" },
      });
    }
    // The range itself is fully measured for the events that existed.
    expect(report.status).toBe("available");
    expect(report.coverage).toEqual({ start: "2026-12-01", end: "2026-12-07" });
    expect(report.note).toContain("unknown, not zero");
  });

  test("a range across Dec 11: the added events are asked for from Dec 11 only", async () => {
    const report = await events("2026-12-08", "2026-12-14");
    expect(eventQueries).toHaveLength(ORIGINAL.length + ADDED.length);
    for (const query of eventQueries) {
      expect(iso(query.endAt)).toBe("2026-12-14T23:59:59.999Z");
      expect(iso(query.startAt)).toBe(
        ADDED.includes(query.event) ? "2026-12-11T00:00:00.000Z" : "2026-12-08T00:00:00.000Z",
      );
    }
    const metrics = byName(report);
    for (const name of ADDED) {
      expect(metrics.get(name)?.coverage).toEqual({ start: "2026-12-11", end: "2026-12-14" });
      expect(metrics.get(name)?.events).toBe(0);
    }
    for (const name of ORIGINAL) {
      expect(metrics.get(name)?.coverage).toEqual({ start: "2026-12-08", end: "2026-12-14" });
    }
    expect(report.status).toBe("available");
    expect(report.coverage).toEqual({ start: "2026-12-08", end: "2026-12-14" });
  });

  test("a range from Dec 11 on: every event covers the whole range", async () => {
    const report = await events("2026-12-11", "2026-12-14");
    expect(eventQueries).toHaveLength(ORIGINAL.length + ADDED.length);
    for (const metric of report.metrics) {
      expect(metric.coverage).toEqual({ start: "2026-12-11", end: "2026-12-14" });
    }
    expect(report.status).toBe("available");
    expect(report.note).not.toContain("added later");
  });
});
