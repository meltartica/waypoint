//! Zhipu AI Coding Plan: a spec-backed provider with its three Z.AI endpoints and API key,
//! and catalogue rows whose hyphenated names still resolve labels and endpoints.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PROVIDER_SPECS_BY_ID } from "@waypoint/adapters";

const spec = PROVIDER_SPECS_BY_ID.get("zhipuai_coding_plan");
const catalogue = readFileSync("apps/api/src/services/provider-catalogue.ts", "utf8");
const webCatalog = readFileSync("apps/web/src/lib/provider-catalog.ts", "utf8");
const dialog = readFileSync("apps/web/src/components/add-account-dialog.tsx", "utf8");

describe("Zhipu AI Coding Plan provider", () => {
  test("is an api-key spec with the three selectable endpoints", () => {
    expect(spec).toBeDefined();
    expect(spec?.label).toBe("Zhipu AI Coding Plan");
    expect(spec?.modelsDevId).toBe("zhipuai-coding-plan");
    expect(spec?.credential).toBe("api_key");
    expect(spec?.endpoints.map((endpoint) => endpoint.url)).toEqual([
      "https://api.z.ai/api/anthropic",
      "https://api.z.ai/api/coding/paas/v4",
      "https://api.z.ai/api/v1",
    ]);
    expect(spec?.defaultEndpoint).toBe("https://api.z.ai/api/coding/paas/v4");
  });

  test("is not duplicated as a promoted catalogue row", () => {
    expect(catalogue).toContain("const PROMOTED = [\"zhipuai\"];");
    expect(catalogue).not.toContain('"zhipuai-coding-plan"');
  });

  test("catalogue keys normalize so labels, endpoints and the API key field resolve", () => {
    expect(webCatalog).toContain("const key = normalizeProviderName(name)");
    expect(webCatalog).toContain("catalog.set(key, {");
    expect(dialog).toContain("normalizeProviderName(String(p.name)) === normalizeProviderName(provider)");
    expect(dialog).toContain('{endpoints.length > 1 && provider !== "deepseek" && (');
  });
});
