/**
 * Public data aggregation helpers: location grouping and weekly retention cohorts.
 */
import { describe, expect, test } from "bun:test";
import { buildWeeklyRetention, parseLocation } from "../src/routes/public-data.js";

describe("public data helpers", () => {
  test("normalizes location into a country/region label", () => {
    expect(parseLocation("Testville, CA, US")).toBe("US");
    expect(parseLocation("Singapore")).toBe("Singapore");
    expect(parseLocation("")).toBe("Unknown");
    expect(parseLocation(null)).toBe("Unknown");
  });

  test("computes week-over-week active user retention over eight weeks", () => {
    const now = Date.UTC(2026, 11, 20, 12);
    const rows = [
      { user_id: "a", week: new Date("2026-12-07T00:00:00Z") },
      { user_id: "b", week: new Date("2026-12-07T00:00:00Z") },
      { user_id: "a", week: new Date("2026-12-14T00:00:00Z") },
      { user_id: "c", week: new Date("2026-12-14T00:00:00Z") },
    ];
    const result = buildWeeklyRetention(rows, 8, now);
    expect(result.cohorts).toHaveLength(8);
    const last = result.cohorts[result.cohorts.length - 1];
    expect(last.activeUsers).toBe(2);
    expect(last.retainedUsers).toBe(1);
    expect(last.retentionRate).toBe(0.5);
    const prev = result.cohorts[result.cohorts.length - 2];
    expect(prev.activeUsers).toBe(2);
  });
});
