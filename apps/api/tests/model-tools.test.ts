//! Tool support is a MODEL property, and the catalogue is not always right about it. Protects the one
//! evidenced exception: a model the catalogue marks `tool_call: true` that answers with pseudo-code in
//! its message body (`<create_document title="…">`) instead of a structured call - which reached the
//! user as raw markup in the bubble and no file.
import { describe, expect, test } from "bun:test";
import { modelTakesTools } from "../src/services/model-capabilities";

describe("models that cannot emit tool calls", () => {
  test("are refused the tool surface even though the catalogue says tool_call: true", async () => {
    // Returns before the catalogue read, so this needs no database.
    expect(await modelTakesTools("deepseek-v4-1-flash-1017")).toBe(false);
  });

  test("an id nobody has characterised keeps the caller's tools", async () => {
    // No catalogue row in a test process, and "unknown" must never narrow: the fallback is `true`.
    expect(await modelTakesTools("some-model-that-does-not-exist")).toBe(true);
  });
});
