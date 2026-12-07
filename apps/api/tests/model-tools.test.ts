//! Tool support follows the catalogue, never a hardcoded exception. A model was once refused tools
//! because it answered in pseudo-call prose, but the real cause was the Mistral adapter not sending
//! the `tools` array at all. The model is tool-capable when it is actually offered the surface.
import { describe, expect, mock, test } from "bun:test";

mock.module("../src/services/model-catalog.js", () => ({
  buildModelCatalog: async () => [
    { id: "deepseek-v4-1-flash-1017", config: { tool_call: true } },
    { id: "text-only-model", config: { tool_call: false } },
  ],
}));

const { modelTakesTools } = await import("../src/services/model-capabilities");

describe("model tool support", () => {
  test("a model the catalogue calls tool-capable keeps the tools", async () => {
    expect(await modelTakesTools("deepseek-v4-1-flash-1017")).toBe(true);
  });

  test("an explicit catalogue false narrows, and only that", async () => {
    expect(await modelTakesTools("text-only-model")).toBe(false);
  });

  test("an id nobody has characterised keeps the caller's tools", async () => {
    expect(await modelTakesTools("some-model-that-does-not-exist")).toBe(true);
  });
});
