/*
 * `knowledge_search`: the model asks its own question of the person's notes.
 *
 * The invariant that matters is not "it finds things" but "it never invents them": an empty
 * library, an unreadable row and a query nothing matches all have to come back as a result the
 * model can speak from. A tool that returns an empty string teaches a model to fill the gap.
 *
 * No database: the ranking half is pure, and the two message shapes are asserted against it.
 */
import { describe, expect, test } from "bun:test";

const { KNOWLEDGE_SEARCH_TOOL } = await import("../src/services/knowledge-tool.js");
const { normalizeForMatch, rankByMatch, triggerTerms } = await import(
  "../src/services/keyword-match.js"
);

describe("the tool description", () => {
  test("tells the model when to use it, not what it does", () => {
    expect(KNOWLEDGE_SEARCH_TOOL.name).toBe("knowledge_search");
    // Names the situations, because "search knowledge" produced a call per turn.
    for (const phrase of ["what did we decide", "deploy process", "who owns billing"]) {
      expect(KNOWLEDGE_SEARCH_TOOL.description).toContain(phrase);
    }
  });

  test("forbids the two failures it exists to prevent", () => {
    expect(KNOWLEDGE_SEARCH_TOOL.description).toContain("do not invent");
    expect(KNOWLEDGE_SEARCH_TOOL.description).toContain("do not search twice");
  });

  test("takes one query and nothing else", () => {
    expect(Object.keys(KNOWLEDGE_SEARCH_TOOL.parameters.properties)).toEqual(["query"]);
    expect(KNOWLEDGE_SEARCH_TOOL.parameters.required).toEqual(["query"]);
  });
});

describe("ranking, which is what the search is for", () => {
  const entries = [
    { item: "db", triggers: ["database migration"] },
    { item: "deploy", triggers: ["deploy process"] },
    { item: "billing", triggers: ["billing owner"] },
  ];

  test("a two-word query picks the entry it names", () => {
    const ranked = rankByMatch(normalizeForMatch("deploy process"), entries, 3);
    expect(ranked.map((r) => r.item)).toEqual(["deploy"]);
  });

  test("a model's natural phrasing still finds the keyworded note", () => {
    // The fallback path: the query's content words appear in the entry's keywords.
    const terms = triggerTerms(normalizeForMatch("how do we run database migrations"));
    const haystack = normalizeForMatch("database migration");
    expect(terms.some((term) => haystack.includes(term))).toBe(true);
  });

  test("an unrelated query ranks nothing", () => {
    const ranked = rankByMatch(normalizeForMatch("holiday policy"), entries, 3);
    expect(ranked).toEqual([]);
  });
});
