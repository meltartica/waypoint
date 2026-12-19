/**
 * The "usage over time" axis has to be CONTINUOUS.
 *
 * The API groups by bucket, so a range with no traffic on Tuesday returns Monday and Wednesday and
 * nothing between. A bar chart then draws them adjacent - a quiet day silently disappears and a
 * week of silence looks like the same shape as a week of work. The client is the only side that
 * knows the axis it is about to draw, so it fills the gaps; this pins the filling, not the chart.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

const { COST_AXIS_WIDTH, USAGE_CHART_MARGIN, fillBuckets } = await import(
  "../src/components/usage-over-time.tsx"
);

const point = (iso: string, cost = 0) => ({
  bucket: iso,
  requests: cost > 0 ? 1 : 0,
  input: 0,
  output: 0,
  cost,
});

describe("fillBuckets", () => {
  test("inserts the days between two buckets as zeros", () => {
    const filled = fillBuckets([point("2026-12-01T00:00:00.000Z", 1), point("2026-12-04T00:00:00.000Z", 2)], "day");
    expect(filled).toHaveLength(4);
    expect(filled.map((row) => row.cost)).toEqual([1, 0, 0, 2]);
    expect(filled[1]?.requests).toBe(0);
  });

  test("months are filled the same way", () => {
    const filled = fillBuckets([point("2026-09-01T00:00:00.000Z"), point("2026-12-01T00:00:00.000Z")], "month");
    expect(filled).toHaveLength(4);
  });

  test("a single bucket is left alone - one bar is a legitimate chart", () => {
    const one = [point("2026-12-01T00:00:00.000Z", 3)];
    expect(fillBuckets(one, "day")).toEqual(one);
  });

  test("an empty series stays empty rather than inventing a range", () => {
    expect(fillBuckets([], "day")).toEqual([]);
  });
});

describe("usage chart right inset", () => {
  test("chart margin and cost axis width keep right ticks inside the card", () => {
    expect(USAGE_CHART_MARGIN.right).toBe(12);
    expect(COST_AXIS_WIDTH).toBe(44);
    const source = readFileSync("apps/web/src/components/usage-over-time.tsx", "utf8");
    expect(source).toContain("margin={USAGE_CHART_MARGIN}");
    expect(source).toContain("width={COST_AXIS_WIDTH}");
    expect(source).not.toContain("margin={{ left: 4, right: 4");
  });
});
