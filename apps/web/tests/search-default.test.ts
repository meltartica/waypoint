/**
 * Search is ON by default.
 *
 * It shipped off, so a person typing "Search for the latest …" got "I cannot search" while the
 * Tools menu said nothing about a required toggle. The flag is persisted, so turning it off
 * still sticks.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");

describe("the chat's web search toggle", () => {
  test("starts on", () => {
    expect(source).toContain('usePersistedFlag("waypoint.quickchat.search", true)');
  });

  test("still decides whether the run asks for the tool", () => {
    expect(source).toContain("...(useSearch ? { webSearch: true } : {})");
  });
});
