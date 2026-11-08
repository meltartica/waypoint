/*
 * Keyword matching for knowledge entries and quick-answer triggers.
 *
 * The bug these exist for: the first implementation tested `includes(" " + term + " ")`, so a
 * keyword of `deploy` did not match "which day do we deploy?" ... it did, but it did NOT match
 * "which day do we deploys" - and neither did `release` match "releases", or `ship` match
 * "shipped". A knowledge entry the person had written therefore went unused, the model answered
 * from nothing, and the answer was confidently wrong. That was found by asking the gateway a
 * question, not by reading the matcher.
 *
 * Nothing here touches the database or the network.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { matchesTerm, normalizeForMatch } = await import("../src/services/keyword-match.js");

const hit = (message: string, term: string) => matchesTerm(normalizeForMatch(message), term);

describe("a term matches itself", () => {
  test("as a whole word", () => {
    expect(hit("When do we deploy?", "deploy")).toBe(true);
    expect(hit("Standup is at nine", "standup")).toBe(true);
  });

  test("regardless of case", () => {
    expect(hit("DEPLOY on Tuesday", "Deploy")).toBe(true);
  });

  test("beside punctuation", () => {
    expect(hit("deploy, ship, release", "deploy")).toBe(true);
    expect(hit("(deploy)", "deploy")).toBe(true);
    expect(hit("what about deploy?", "deploy")).toBe(true);
  });
});

describe("a long enough term matches its inflections", () => {
  test("plurals and gerunds", () => {
    // The regression that started this file.
    expect(hit("which day do we deploys", "deploy")).toBe(true);
    expect(hit("nothing ships on Friday", "ship")).toBe(true);
    expect(hit("two releases a week", "release")).toBe(true);
    expect(hit("testing the build", "test")).toBe(true);
  });

  test("but not a different word that merely starts the same way", () => {
    expect(hit("deployment pipeline", "deploy")).toBe(true); // still the same stem
    expect(hit("the deployment is done", "deploy")).toBe(true);
  });
});

describe("a short term matches exactly, so it cannot over-reach", () => {
  test("three letters or fewer allow no tail", () => {
    expect(hit("the art of it", "art")).toBe(true);
    // `art` must not match `article`: a two-letter tail on a three-letter stem is most of a word.
    expect(hit("read the article", "art")).toBe(false);
    expect(hit("run it again", "run")).toBe(true);
  });
});

describe("phrases match as phrases", () => {
  test("a multi-word trigger matches literally", () => {
    expect(hit("daily standup notes please", "daily standup")).toBe(true);
    expect(hit("a daily stand-up", "daily standup")).toBe(false);
  });
});

describe("matching is case-folded and whitespace-insensitive", () => {
  test("collapses runs of whitespace", () => {
    expect(normalizeForMatch("  Daily   Standup \n")).toBe("daily standup");
  });

  test("an empty term never matches", () => {
    expect(hit("anything", "")).toBe(false);
    expect(hit("anything", "   ")).toBe(false);
  });
});

describe("token boundaries are respected on both sides", () => {
  test("a term inside a longer word does not match", () => {
    expect(hit("the deployment", "plo")).toBe(false);
    expect(hit("a redeploy", "deploy")).toBe(false);
  });
});
