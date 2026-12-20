/**
 * Daily usage-trend filling: every UTC day in the 14-day window is present,
 * including zero days, so the Models and Provider bar graphs show real gaps.
 */
import { describe, expect, test } from "bun:test";
import { fillUsageTrend } from "../src/services/usage-trend.js";

describe("usage trend buckets", () => {
  test("fills missing days with zeros and keeps row values", () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const series = fillUsageTrend(
      [
        { day: new Date("2026-12-19T00:00:00.000Z"), requests: 4, tokens: 1200, cost: 0.012 },
        { day: new Date("2026-12-06T00:00:00.000Z"), requests: 2, tokens: 500, cost: 0.005 },
      ],
      now,
      14,
    );
    expect(series).toHaveLength(14);
    expect(series[0]).toEqual({ date: "2026-12-07", requests: 0, tokens: 0, cost: 0 });
    expect(series.at(-2)).toEqual({
      date: "2026-12-19",
      requests: 4,
      tokens: 1200,
      cost: 0.012,
    });
    expect(series.at(-1)).toEqual({ date: "2026-12-20", requests: 0, tokens: 0, cost: 0 });
  });

  test("ignores rows outside the window and leaves one day when asked", () => {
    const now = Date.UTC(2026, 11, 20, 23, 59, 0);
    const series = fillUsageTrend(
      [{ day: new Date("2026-12-20T00:00:00.000Z"), requests: 1, tokens: 20, cost: 0 }],
      now,
      1,
    );
    expect(series).toEqual([{ date: "2026-12-20", requests: 1, tokens: 20, cost: 0 }]);
  });
});
