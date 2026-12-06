/**
 * The provider catalogue: what models.dev describes, mapped to rows.
 *
 * The failure this prevents is a list with holes in it: a provider whose `name` is missing would
 * render as a blank row (or be dropped), and a provider without a documented base URL must still be
 * listed - "endpoint required" is a usable state, the add form asks for one. Both are one line of
 * mapping away from being wrong in a way nobody notices until the page is open.
 *
 * Pure: no network, no database.
 */
import { describe, expect, test } from "bun:test";

const { catalogProviderRows } = await import("../src/services/catalog-providers.js");

describe("catalogProviderRows", () => {
  test("keeps the four facts the page and the add form need", () => {
    const [row] = catalogProviderRows({
      "fireworks-ai": {
        name: "Fireworks AI",
        api: "https://api.fireworks.ai/inference/v1/",
        doc: "https://fireworks.ai/docs/",
        npm: "@ai-sdk/openai-compatible",
        env: ["FIREWORKS_API_KEY"],
        models: { x: {} },
      },
    });
    expect(row).toMatchObject({
      id: "fireworks-ai",
      name: "Fireworks AI",
      api: "https://api.fireworks.ai/inference/v1/",
      doc: "https://fireworks.ai/docs/",
      npm: "@ai-sdk/openai-compatible",
    });
    // `models` is not part of a provider ROW; prices carry the models.
    expect(row).not.toHaveProperty("models");
  });

  test("a provider with no name still appears, under its id", () => {
    const [row] = catalogProviderRows({ mystery: { env: ["MYSTERY_KEY"] } });
    expect(row.name).toBe("mystery");
  });

  test("no documented base URL is null, not an empty string", () => {
    // An empty string would pre-fill an input with nothing and pass a truthiness check in the UI.
    const [row] = catalogProviderRows({ perplexity: { name: "Perplexity" } });
    expect(row.api).toBeNull();
    expect(row.doc).toBeNull();
  });
});
