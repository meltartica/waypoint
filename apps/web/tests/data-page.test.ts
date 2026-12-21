/**
 * Public data pages: formatting helpers, public route wiring and the sections
 * rendered by /data plus company and model detail pages.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  formatCompact,
  formatMs,
  formatPercent,
  formatSpeed,
  formatTimestamp,
  formatUsd,
} from "../src/pages/Data";
import { axisScale } from "../src/components/usage-graph";

const read = (path: string) => readFileSync(path, "utf8");

describe("data formatters", () => {
  test("compact numbers, money, percents and timestamps", () => {
    expect(formatCompact(999)).toBe("999");
    expect(formatCompact(1_500)).toBe("1.5K");
    expect(formatCompact(2_000_000_000)).toBe("2B");
    expect(formatUsd(0.004)).toBe("$0.0040");
    expect(formatUsd(0.00004)).toBe("$0.00004");
    expect(formatUsd(0.000004)).toBe("$0.000004");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(1.25)).toBe("$1.25");
    expect(formatPercent(0.987)).toBe("98.7%");
    expect(formatMs(123)).toBe("123 ms");
    expect(formatSpeed(4.23)).toBe("4.2 tok/s");
    expect(formatTimestamp("2026-12-20T10:30:00.000Z").length).toBeGreaterThan(0);
    expect(formatTimestamp(null)).toBe("-");
  });
});

describe("custom usage graph", () => {
  test("rounds axis ticks above the tallest day", () => {
    const scale = axisScale(65_191);
    expect(scale.max).toBe(80_000);
    expect(scale.ticks).toEqual([0, 20_000, 40_000, 60_000, 80_000]);
    expect(axisScale(0).max).toBe(1);
  });
});

describe("public data routes and pages", () => {
  const app = read("apps/web/src/console-app.tsx");
  const page = read("apps/web/src/pages/Data.tsx");
  const graph = read("apps/web/src/components/usage-graph.tsx");
  const breadcrumb = read("apps/web/src/components/data-breadcrumb.tsx");
  const logo = read("apps/web/src/components/model-logo.tsx");
  const company = read("apps/web/src/pages/DataCompany.tsx");
  const model = read("apps/web/src/pages/DataModel.tsx");

  test("mounts /data, company and model pages publicly", () => {
    expect(app).toContain('const Data = lazy(() => import("./pages/Data"));');
    expect(app).toContain('const DataCompany = lazy(() => import("./pages/DataCompany"));');
    expect(app).toContain('const DataModel = lazy(() => import("./pages/DataModel"));');
    expect(app).toContain('<Route path="/data" element={page(<Data />)} />');
    expect(app).toContain('<Route path="/data/:company" element={page(<DataCompany />)} />');
    expect(app).toContain('<Route path="/data/:company/:model" element={page(<DataModel />)} />');
    expect(app.indexOf('path="/data/:company"')).toBeLessThan(app.indexOf("<RequireConsole>"));
    expect(company).toContain("fetch(`/api/data/${encodeURIComponent(companySlug)}`");
    expect(model).toContain("fetch(`/api/data/${encodeURIComponent(companySlug)}/${encodeURIComponent(modelSlug)}`");
  });

  test("renders graph, horizontal leaderboards and per-model metric sections", () => {
    for (const title of [
      "Top Models",
      "Market Share by Company",
      "Cache Ratio",
      "Token Cost",
      "Session Cost",
      "Model Speed",
      "Geographic breakdown",
    ]) {
      expect(page).toContain(title);
    }
    expect(page).toContain("<UsageGraph");
    expect(page).not.toContain('from "recharts"');
    expect(page).not.toContain("<BarChart");
    expect(graph).not.toContain("recharts");
    expect(graph).toContain("usage-bar-rise");
    expect(graph).toContain("usage-spotlight");
    expect(graph).toContain("usage-tip");
    expect(graph).toContain("aria-pressed={pinned === index}");
    expect(graph).toContain('event.key === "ArrowRight"');
    expect(graph).toContain("setHoveredIndex(null)");
    expect(graph).toContain("const highlightIndex = hoveredIndex");
    expect(graph).not.toContain("legendKey");
    expect(graph).not.toContain("seriesTotals");
    expect(graph).not.toContain("flex flex-wrap gap-x-4 gap-y-2");
    const leaderboard = page.slice(page.indexOf("export function ModelLeaderboard"), page.indexOf("export function CacheRatioList"));
    expect(leaderboard).toContain("<ModelLogo");
    expect(leaderboard).toContain("w-48");
    expect(leaderboard).toContain("requests");
    expect(leaderboard).toContain("tokens");
    for (const removed of ["Cost / 1M", "Cache ratio", "Session cost", "Avg latency"]) {
      expect(leaderboard).not.toContain(removed);
    }
    expect(breadcrumb).toContain("<ArrowLeft");
    expect(breadcrumb).toContain("rounded-full");
    expect(breadcrumb).toContain("flex-wrap");
    expect(breadcrumb).toContain('aria-current="page"');
    expect(breadcrumb).not.toContain("overflow-x-auto");
    expect(logo).toContain("MODEL_LOGOS");
    expect(logo).toContain("XiaomiMiMo");
    expect(logo).toContain("companyInitials");
    expect(page).toContain("<ModelLeaderboard");
    expect(page).toContain('kind="company"');
    expect(page).toContain('from "@/components/ui/scroll-area"');
    expect(page).not.toContain("Weekly retention");
    expect(page).not.toContain("formatWeek");
    const cache = page.slice(page.indexOf("export function CacheRatioList"), page.indexOf("export function TokenCostList"));
    const cost = page.slice(page.indexOf("export function TokenCostList"), page.indexOf("export function SessionCostList"));
    const session = page.slice(page.indexOf("export function SessionCostList"), page.indexOf("export function ModelSpeedList"));
    for (const section of [cache, cost, session]) {
      expect(section).not.toContain("hidden sm:block");
      expect(section).toContain("RANK_LIMIT");
    }
    expect(cache).toContain("<RankedRow");
    expect(cost).toContain("<RankedRow");
    expect(session).toContain("<ShareBar");
    expect(session).toContain("Cost / session");
    expect(session).toContain("Tokens / session");
    expect(session).toContain("a.sessionCost - b.sessionCost || a.sessionTokens - b.sessionTokens");
    expect(session).toContain("bg-rose-500");
    expect(session).toContain("bg-sky-500");
    expect(session).not.toContain("<SessionPanel");
    expect(page).not.toContain("function SessionPanel");
    expect(page).toContain("grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_minmax(0,1fr)]");
    expect(page).toContain("size={20} bare");
    expect(page).not.toContain("Aggregated over the last");
    expect(page).not.toContain("Generated {");
    expect(graph).toContain("of this day's tokens");
    expect(graph).toContain("useCompanies ? `${Math.round(tick)}%`");
    const market = page.slice(page.indexOf("Market Share by Company"), page.indexOf("Geographic breakdown"));
    expect(market).toContain("<ModelLogo company={company.name} size={34} />");
    expect(market).toContain("w-48");
    expect(market).toContain("<ShareBar");
    expect(page).toContain("<DataCardHeader");
    const header = read("apps/web/src/components/data-card-header.tsx");
    expect(header).not.toContain("LucideIcon");
    expect(header).not.toContain("<Icon");
    expect(header).not.toContain("tone");
    const shell = read("apps/web/src/components/data-page-shell.tsx");
    expect(shell).toContain("<ScrollArea");
    expect(shell).toContain("h-dvh");
    expect(page).toContain("<DataPageShell>");
    expect(company).toContain("<DataPageShell>");
    expect(model).toContain("<DataPageShell>");
    expect(company).toContain("<UsageGraph");
    expect(company).toContain("<DataCardHeader");
    expect(model).toContain("<DataCardHeader");
    expect(company).not.toContain("Generated {");
    expect(model).not.toContain("Generated {");
    expect(company).toContain("<ModelLeaderboard");
    expect(company).toContain("<DataBreadcrumb");
    expect(company).toContain("<ModelLogo");
    expect(model).toContain("<UsageGraph");
    expect(model).toContain("<DataBreadcrumb");
    expect(model).toContain("<ModelLogo");
    expect(model).toContain("<ProviderIcon");
    expect(model).not.toContain("<ProviderTile");
    expect(model).toContain("providerLabelFor(row.provider)");
    expect(model).not.toContain('<span className="font-medium">{row.provider}</span>');
    expect(model).toContain("Provider");
    expect(page).not.toContain("RefreshCw");
    expect(company).not.toContain("RefreshCw");
    expect(model).not.toContain("RefreshCw");
    expect(page).toContain("Gateway Data");
    expect(page).not.toContain("bg-primary/12");
    expect(page).toContain("text-3xl font-semibold tracking-tight sm:text-4xl");
  });
});
