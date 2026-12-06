/*
 * The automatic half of memory: parsing what the extractor said, and deciding it is new.
 *
 * The dedupe is the part with a real failure mode. An enabled toggle runs one extraction call per
 * turn, and a model re-saving "prefers Postgres" as "prefers Postgres for new services" every
 * turn would fill the list with paraphrases of one sentence - which looks like a working feature
 * until somebody reads it.
 *
 * Pure: no database, no provider call.
 */
import { describe, expect, test } from "bun:test";

const { isDuplicateMemory, parseCandidates } = await import("../src/services/memory-capture.js");

describe("parseCandidates", () => {
  test("takes one fact per line, with or without a bullet", () => {
    const text = "- Prefers TypeScript.\nPrefers Postgres for new services.";
    expect(parseCandidates(text)).toEqual([
      "Prefers TypeScript.",
      "Prefers Postgres for new services.",
    ]);
  });

  test("caps at two, because three facts is a summary", () => {
    expect(parseCandidates("- a\n- b\n- c\n- d")).toHaveLength(2);
  });

  test("an empty or commentary-only answer saves nothing", () => {
    expect(parseCandidates("")).toEqual([]);
    expect(parseCandidates("\n\n   \n")).toEqual([]);
  });

  test("drops a line over the memory cap instead of truncating it into nonsense", () => {
    expect(parseCandidates(`- ${"x".repeat(1001)}`)).toEqual([]);
  });
});

describe("isDuplicateMemory", () => {
  const known = ["Prefers Postgres over MySQL for new services."];

  test("the same fact, reworded, is a duplicate", () => {
    expect(isDuplicateMemory("Prefers Postgres for new services.", known)).toBe(true);
  });

  test("the same words in a different sentence shape are a duplicate", () => {
    expect(isDuplicateMemory("Their default is Postgres for new services.", known)).toBe(true);
  });

  test("a different fact about the same subject is not", () => {
    expect(isDuplicateMemory("Runs Postgres 16 in production.", known)).toBe(false);
  });

  test("nothing stored means nothing is a duplicate", () => {
    expect(isDuplicateMemory("Anything at all.", [])).toBe(false);
  });
});
