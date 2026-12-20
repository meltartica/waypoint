/**
 * Models and Provider pages render the daily usage bar graph from the shared
 * `/tokens/trend` hook when the caller can view usage.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");

describe("usage over time on Models and Provider pages", () => {
  test("hook queries the trend endpoint with provider/model filters", () => {
    const hooks = read("apps/web/src/hooks/useApi.ts");
    expect(hooks).toContain('api.get(`/tokens/trend${suffix}`)');
    expect(hooks).toContain('queryKey: ["usage-trend"');
  });

  test("usage trend card reuses the custom graph and shows an empty state", () => {
    const card = read("apps/web/src/components/usage-trend-card.tsx");
    expect(card).toContain("useUsageTrend");
    expect(card).toContain("<UsageGraph");
    expect(card).toContain("compact={compact}");
    expect(card).toContain("No usage recorded in the last");
  });

  test("ProviderDetail mounts the graph behind usage.view and Models has none", () => {
    const models = read("apps/web/src/pages/Models.tsx");
    expect(models).not.toContain("UsageTrendCard");
    expect(models).not.toContain('"usage.view"');

    const provider = read("apps/web/src/pages/ProviderDetail.tsx");
    expect(provider).toContain('hasPermission(me?.permissions ?? [], "usage.view")');
    expect(provider).toContain("<UsageTrendCard");
    expect(provider).toContain("provider={apiName}");
  });

  test("trend route requires usage.view", () => {
    const routes = read("apps/api/src/routes/tokens.ts");
    expect(routes).toContain('tokenRoutes.get("/trend", requirePermission("usage.view")');
    expect(routes).toContain("getUsageTrend");
  });
});
