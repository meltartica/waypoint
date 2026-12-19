/**
 * The model catalogue must mirror what the provider says this account can serve.
 *
 * OpenCode Zen/Go expose their account-scoped `/models` to a bearer API key, so
 * discovery asks them instead of falling back to models.dev's wider set. The
 * catalogue and sync must not union models.dev ids into every account either:
 * that is how Codex free accounts ended up advertising OpenAI's whole catalogue.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { catalogueIncludesModelsDevIds, PROVIDER_SPECS_BY_ID } from "@waypoint/adapters";

describe("account-scoped model catalogues", () => {
  test("OpenCode Zen and Go fetch their own models with a bearer key", () => {
    for (const [id, url] of [
      ["opencode_zen", "https://opencode.ai/zen/v1/models"],
      ["opencode_go", "https://opencode.ai/zen/go/v1/models"],
    ] as const) {
      const spec = PROVIDER_SPECS_BY_ID.get(id);
      expect(spec?.modelsUrl).toBe(url);
      expect(spec?.discovery.kind).toBe("bearer");
    }
  });

  test("models.dev extends only providers that resell omitted vendors", () => {
    expect(catalogueIncludesModelsDevIds("mistral")).toBe(true);
    for (const accountScoped of ["codex", "opencode_zen", "opencode_go", "github_copilot"]) {
      expect(catalogueIncludesModelsDevIds(accountScoped)).toBe(false);
    }
    const catalog = readFileSync("apps/api/src/services/model-catalog.ts", "utf8");
    const routes = readFileSync("apps/api/src/routes/providers.ts", "utf8");
    expect(catalog).toContain("addCatalogModelIds(byProvider)");
    expect(routes).toContain("catalogueIncludesModelsDevIds(provider)");
    expect(routes).toContain("prisma.account.updateMany({");
  });
});
