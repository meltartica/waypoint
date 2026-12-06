/*
 * Regression: the chat header said "AI" for the whole first second of a turn.
 *
 * The provider is the router's decision and only lands on the server row when the turn ends, so a
 * mid-turn hydration carries `provider: null`. Replacing the transcript wholesale threw away the
 * attribution the client had already been given by the picker.
 */
import { describe, expect, test } from "bun:test";
import { mergeAttribution } from "../src/lib/transcript-merge";

const assistant = (id: string, provider?: string, model?: string) => ({ id, provider, model });

describe("transcript attribution merge", () => {
  test("keeps the provider the client already had when the server copy has none", () => {
    const [merged] = mergeAttribution([assistant("m1", undefined, undefined)], [assistant("m1", "groq", "openai/gpt-oss-120b")]);
    expect(merged.provider).toBe("groq");
    expect(merged.model).toBe("openai/gpt-oss-120b");
  });

  test("the server's own attribution wins once it exists", () => {
    const [merged] = mergeAttribution([assistant("m1", "opencode_go", "x")], [assistant("m1", "groq", "y")]);
    expect(merged.provider).toBe("opencode_go");
    expect(merged.model).toBe("x");
  });

  test("a message the client has never seen is untouched", () => {
    const [merged] = mergeAttribution([assistant("m2", undefined, undefined)], [assistant("m1", "groq", "m")]);
    expect(merged).toEqual(assistant("m2", undefined, undefined));
  });

  test("nothing local means nothing to merge", () => {
    const next = [assistant("m1", undefined, undefined)];
    expect(mergeAttribution(next, [])).toBe(next);
  });
});
