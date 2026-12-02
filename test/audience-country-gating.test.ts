// Website country data covers the selected range's COMPLETED UTC days, in one
// Umami query: unique sessions over that window, never a sum of daily values.
// The day in progress is never included, and a range with no completed day
// gets no countries. Countries under 10 sessions are withheld (#88 changed the
// rule from one completed day to the whole range, by decision). The server
// derives the window from its own clock, so a client cannot ask for the open
// day. This runs the real /audience route against a real local HTTP server
// standing in for Umami and records the country queries it actually receives.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker from "../src/index";
import { resetUmamiLivenessCache } from "../src/lib/umami";
import type { Bindings } from "../src/types";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

let server: ReturnType<typeof Bun.serve>;
let countryQueries: { startAt: string; endAt: string }[] = [];
let statsQueries = 0;
let statsWindows: { startAt: string; endAt: string }[] = [];
let umamiFirstAt = Date.parse("2026-01-01T00:00:00Z");

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/daterange")) {
        // Umami has data from umamiFirstAt up to this moment.
        return Response.json({ startAt: umamiFirstAt, endAt: Date.now() });
      }
      if (url.pathname.endsWith("/stats")) {
        statsQueries++;
        statsWindows.push({
          startAt: url.searchParams.get("startAt") ?? "",
          endAt: url.searchParams.get("endAt") ?? "",
        });
        return Response.json({ visitors: 40, visits: 44, pageviews: 90 });
      }
      if (url.pathname.endsWith("/metrics") && url.searchParams.get("type") === "country") {
        countryQueries.push({
          startAt: url.searchParams.get("startAt") ?? "",
          endAt: url.searchParams.get("endAt") ?? "",
        });
        return Response.json([
          { x: "US", y: 25 },
          { x: "DE", y: 15 },
          { x: "FR", y: 4 },
        ]);
      }
      return new Response("not found", { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  countryQueries = [];
  statsQueries = 0;
  statsWindows = [];
  umamiFirstAt = Date.parse("2026-01-01T00:00:00Z");
  resetUmamiLivenessCache();
});

async function audience(start: string, end: string) {
  const env = {
    UMAMI_BASE_URL: `http://localhost:${server.port}`,
    UMAMI_WEBSITE_ID: "site-1",
    UMAMI_API_KEY: "key-1",
  } as unknown as Bindings;
  const res = await worker.fetch(
    new Request(`https://x/observability/api/audience?start=${start}&end=${end}`),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    country_breakdown_scope: string;
    umami: {
      visitors: number | null;
      country_visitors: number | null;
      country_coverage: { start: string; end: string } | null;
      countries: { label: string; value: number }[];
    };
  };
}

const iso = (at: string) => new Date(Number(at)).toISOString();

describe("website country data covers the range's completed UTC days", () => {
  test("one completed day: one country query for exactly that day", async () => {
    const body = await audience(day(-3), day(-3));
    expect(body.country_breakdown_scope).toBe("completed_days");
    expect(countryQueries).toHaveLength(1);
    expect(iso(countryQueries[0].startAt)).toBe(`${day(-3)}T00:00:00.000Z`);
    expect(iso(countryQueries[0].endAt)).toBe(`${day(-3)}T23:59:59.999Z`);
    expect(body.umami.country_coverage).toEqual({ start: day(-3), end: day(-3) });
    expect(body.umami.countries.length).toBeGreaterThan(0);
  });

  test("a week ending yesterday: one query over the whole week", async () => {
    const body = await audience(day(-7), day(-1));
    expect(body.country_breakdown_scope).toBe("completed_days");
    expect(statsQueries).toBe(1);
    expect(countryQueries).toHaveLength(1);
    expect(iso(countryQueries[0].startAt)).toBe(`${day(-7)}T00:00:00.000Z`);
    expect(iso(countryQueries[0].endAt)).toBe(`${day(-1)}T23:59:59.999Z`);
    expect(body.umami.country_coverage).toEqual({ start: day(-7), end: day(-1) });
    expect(body.umami.visitors).toBe(40);
    // Same window for the total and the countries: one summary query serves both.
    expect(body.umami.country_visitors).toBe(40);
  });

  test("a week that ends today: countries stop at yesterday, the open day is left out", async () => {
    const body = await audience(day(-6), day(0));
    expect(body.country_breakdown_scope).toBe("completed_days");
    expect(countryQueries).toHaveLength(1);
    expect(iso(countryQueries[0].endAt)).toBe(`${day(-1)}T23:59:59.999Z`);
    expect(body.umami.country_coverage).toEqual({ start: day(-6), end: day(-1) });
    // The map's total is counted over the same days as its rows: a second
    // summary query for the country window, ending yesterday.
    expect(statsQueries).toBe(2);
    expect(statsWindows.map((w) => iso(w.endAt))).toContain(`${day(-1)}T23:59:59.999Z`);
    expect(body.umami.country_visitors).toBe(40);
  });

  test("a range from before website analytics began starts at its first record", async () => {
    umamiFirstAt = Date.parse(`${day(-10)}T14:30:00.000Z`);
    const body = await audience(day(-60), day(-1));
    expect(countryQueries).toHaveLength(1);
    expect(iso(countryQueries[0].startAt)).toBe(`${day(-10)}T14:30:00.000Z`);
    expect(body.umami.country_coverage).toEqual({ start: day(-10), end: day(-1) });
  });

  test("country values under 10 are withheld from the answer", async () => {
    const body = await audience(day(-7), day(-1));
    // The stand-in reports US 25, DE 15 and FR 4: FR is withheld, and alone it
    // is too small to be shown even as "Other / withheld".
    expect(body.umami.countries.map((c) => c.label)).toEqual(["US", "DE"]);
    expect(
      (body.umami as { suppressed_small_countries?: boolean }).suppressed_small_countries,
    ).toBe(true);
  });

  test("today alone, still in progress: no country query", async () => {
    const body = await audience(day(0), day(0));
    expect(body.country_breakdown_scope).toBe("in_progress_day");
    expect(countryQueries).toEqual([]);
    expect(body.umami.countries).toEqual([]);
    expect(body.umami.country_coverage).toBeNull();
    expect(body.umami.country_visitors).toBeNull();
  });

  test("a future day: no country query", async () => {
    const body = await audience(day(2), day(2));
    expect(body.country_breakdown_scope).toBe("future_day");
    expect(countryQueries).toEqual([]);
  });
});
