/**
 * Public gateway data page: compact formatters, public route wiring, and the
 * required aggregate sections. Source contracts guard the unauthenticated route
 * and the bare public fetch the credentials allowlist depends on.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  formatCompact,
  formatDecimal,
  formatMs,
  formatPercent,
  formatSpeed,
  formatTimestamp,
  formatUsd,
  formatWeek,
} from "../src/pages/Data";

const read = (path: string) => readFileSync(path, "utf8");

describe("data page formatters", () => {
  test("formatCompact abbreviates counts and trims trailing zeros", () => {
    expect(formatCompact(0)).toBe("0");
    expect(formatCompact(999)).toBe("999");
    expect(formatCompact(1_000)).toBe("1K");
    expect(formatCompact(1_500)).toBe("1.5K");
    expect(formatCompact(125_000)).toBe("125K");
    expect(formatCompact(1_200_000)).toBe("1.2M");
    expect(formatCompact(2_500_000_000)).toBe("2.5B");
    expect(formatCompact(Number.NaN)).toBe("-");
  });

  test("formatUsd uses four decimals below one dollar and two above", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(0.25)).toBe("$0.2500");
    expect(formatUsd(12.5)).toBe("$12.50");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("-");
  });

  test("formatPercent renders ratios with one decimal", () => {
    expect(formatPercent(0)).toBe("0.0%");
    expect(formatPercent(0.1234)).toBe("12.3%");
    expect(formatPercent(1)).toBe("100.0%");
    expect(formatPercent(Number.NaN)).toBe("-");
  });

  test("latency, speed, decimal and date helpers tolerate missing values", () => {
    expect(formatMs(349.6)).toBe("350 ms");
    expect(formatMs(0)).toBe("0 ms");
    expect(formatMs(null)).toBe("-");
    expect(formatSpeed(12.34)).toBe("12.3 tok/s");
    expect(formatSpeed(undefined)).toBe("-");
    expect(formatDecimal(2.46)).toBe("2.5");
    expect(formatDecimal(Number.NaN)).toBe("-");
    expect(formatWeek("2026-12-07T00:00:00.000Z")).toBe("Dec 7");
    expect(formatWeek("not-a-date")).toBe("not-a-date");
    expect(formatWeek(null)).toBe("-");
    expect(formatTimestamp("not-a-date")).toBe("not-a-date");
    expect(formatTimestamp("")).toBe("-");
    expect(formatTimestamp("2026-12-20T10:30:00.000Z").length).toBeGreaterThan(0);
  });
});

describe("public data route and page wiring", () => {
  const app = read("apps/web/src/console-app.tsx");
  const page = read("apps/web/src/pages/Data.tsx");

  test("mounts /data lazily outside RequireAuth next to /status", () => {
    expect(app).toContain('const Data = lazy(() => import("./pages/Data"));');
    expect(app).toContain('<Route path="/data" element={page(<Data />)} />');
    expect(app).toContain('<Route path="/status" element={page(<Health />)} />');
    expect(app.indexOf('path="/data"')).toBeGreaterThan(-1);
    expect(app.indexOf('path="/data"')).toBeLessThan(app.indexOf("<RequireAuth>"));
  });

  test("fetches the public endpoint with bare fetch, not the axios instance", () => {
    expect(page).toContain('fetch("/api/data"');
    expect(page).not.toContain('from "@/lib/api"');
    expect(page).not.toContain("api.get(");
    expect(read("apps/web/tests/api-credentials.test.ts")).toContain('"/api/data"');
  });

  test("renders the required sections, states and footer metadata", () => {
    for (const text of [
      "Gateway Data",
      "Aggregate usage from gateway requests.",
      "Top models",
      "Model speed",
      "Session cost",
      "Weekly retention",
      "Market share",
      "Geographic breakdown",
      "Cost per 1M tokens",
      "Cache ratio",
      "Avg session cost",
      "No request data yet.",
      "DataSkeleton",
      "Could not load gateway data",
      "Try again",
      "generatedAt",
      "windowDays",
      "summary.costPer1MTokens",
      "topModels",
      "modelSpeed",
      "sessionCost",
      "weeklyRetention",
      "marketShare",
      "geographicBreakdown",
    ]) {
      expect(page).toContain(text);
    }
  });

  test("uses the shared UI tokens/components, guards overflow and has no em dashes", () => {
    expect(page).toContain('from "@/components/ui/card"');
    expect(page).toContain('from "@/components/ui/skeleton"');
    expect(page).toContain("min-w-0");
    expect(page).toContain("break-words");
    expect(page).not.toContain("\u2014");
    expect(page).not.toContain("\u2013");
  });
});
