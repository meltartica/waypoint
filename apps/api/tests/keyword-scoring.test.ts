/**
 * Scoring, and the two retrieval surfaces that now depend on it.
 *
 * The bug class this covers: "first match wins" is invisible while a library is small. Once a
 * person has twenty quick answers, an entry created earlier whose trigger is a single common
 * word answers a question that a later, more specific entry was written for - and nothing errors,
 * the reply is just about the wrong thing. Same for the knowledge block taking the newest three
 * matches instead of the best three.
 *
 * Pure functions only: no database, no network.
 */
import { describe, expect, test } from "bun:test";

const {
  normalizeForMatch,
  rankByMatch,
  scoreTriggers,
  triggerTerms,
} = await import("../src/services/keyword-match.js");

const score = (message: string, trigger: string) =>
  scoreTriggers(normalizeForMatch(message), [trigger]);

describe("stopwords are dropped, so a natural question still matches", () => {
  test("the trigger's own stopwords go", () => {
    expect(triggerTerms("where do we deploy")).toEqual(["deploy"]);
    expect(triggerTerms("what is our deploy process")).toEqual(["deploy", "process"]);
  });

  test("a trigger made only of stopwords keeps them", () => {
    // Otherwise the entry would match everything, which is the worst failure mode here.
    expect(triggerTerms("the who")).toEqual(["the", "who"]);
  });

  test("a question phrased naturally matches its bare-noun keyword set", () => {
    expect(score("how do we deploy the api", "deploy api")).toBeGreaterThanOrEqual(1);
  });
});

describe("word order does not matter for a multi-term trigger", () => {
  test("all terms present, any order", () => {
    expect(score("api deploy steps", "deploy api")).toBeGreaterThanOrEqual(1);
    expect(score("deploy the api", "deploy api")).toBeGreaterThanOrEqual(1);
  });

  test("a missing term is a partial match, not a match", () => {
    expect(score("deploy the docs", "deploy api")).toBeLessThan(1);
    expect(score("deploy the docs", "deploy api")).toBeGreaterThan(0);
  });
});

describe("alternatives", () => {
  test("any branch matches the trigger", () => {
    expect(score("how do we ship", "deploy | ship | release")).toBeGreaterThanOrEqual(1);
    expect(score("a release process", "deploy | ship | release")).toBeGreaterThanOrEqual(1);
  });

  test("the best branch decides the score", () => {
    const one = score("release notes", "ship | release notes");
    const other = score("release notes", "ship");
    expect(one).toBeGreaterThan(other);
  });
});

describe("the most specific full match wins", () => {
  test("a two-term trigger beats a one-term trigger that also matches", () => {
    const ranked = rankByMatch(
      normalizeForMatch("where do we deploy the api"),
      [
        { item: "api-entry", triggers: ["api"] },
        { item: "deploy-api-entry", triggers: ["deploy api"] },
      ],
      2,
    );
    expect(ranked[0]?.item).toBe("deploy-api-entry");
  });

  test("ties keep the caller's order, which is the age order the routes pass in", () => {
    const ranked = rankByMatch(
      normalizeForMatch("deploy"),
      [
        { item: "old", triggers: ["deploy"] },
        { item: "new", triggers: ["deploy"] },
      ],
      2,
    );
    expect(ranked.map((r) => r.item)).toEqual(["old", "new"]);
  });

  test("partial matches are excluded, so a canned answer is never fired on half a trigger", () => {
    const ranked = rankByMatch(
      normalizeForMatch("deploy the docs"),
      [{ item: "api", triggers: ["deploy api"] }],
      5,
    );
    expect(ranked).toEqual([]);
  });

  test("the limit is applied after ranking, not before", () => {
    const ranked = rankByMatch(
      normalizeForMatch("deploy api staging"),
      [
        { item: "weak", triggers: ["staging"] },
        { item: "strong", triggers: ["deploy api staging"] },
        { item: "unrelated", triggers: ["holiday"] },
      ],
      1,
    );
    expect(ranked.map((r) => r.item)).toEqual(["strong"]);
  });
});

describe("the single-term behaviour that existed before scoring still holds", () => {
  test("a bare term still matches its inflections and nothing more", () => {
    expect(score("two deploys a day", "deploy")).toBeGreaterThanOrEqual(1);
    expect(score("read the article", "art")).toBe(0);
  });

  test("an empty trigger scores zero rather than matching everything", () => {
    expect(score("anything", "")).toBe(0);
    expect(score("anything", "   ")).toBe(0);
  });
});
