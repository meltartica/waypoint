/**
 * The search dialog's filter row and applied badge.
 *
 * The count sat left of the invisible selection check, the applied badge was measured against the
 * wrapper's uneven padding (`p-1 pb-0`) and painted 2px high, and a heading with no options still
 * rendered "Filter" on its own.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/components/chat-search.tsx", "utf8");

describe("the chat search dialog", () => {
  test("hides the filter section when there is no other kind to filter to", () => {
    expect(source).toContain("filterGroups.length > 0");
    expect(source).not.toContain('heading="Filter">\n            {GROUPS.filter');
  });

  test("right-aligns counts and times through CommandShortcut", () => {
    expect(source).toContain("<CommandShortcut");
    expect(source).toContain("tracking-normal tabular-nums");
  });

  test("centres the applied-filter badge on the input row", () => {
    expect(source).toContain("absolute inset-x-0 top-1 bottom-0 flex items-center justify-end");
  });
});
