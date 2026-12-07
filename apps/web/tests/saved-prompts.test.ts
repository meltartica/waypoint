/**
 * The saved-prompt shelf in the attach menu: a quiet section title, no divider, and an empty state
 * that does not shout at the popover's scale.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");

describe("saved prompts", () => {
  test("has a white, readable section title with no icon", () => {
    expect(source).toContain('className="mb-1 px-1.5 text-sm font-semibold text-foreground"');
    expect(source).not.toContain('<Bookmark className="size-3.5" />\n          Saved prompts');
  });

  test("does not draw a divider above the section", () => {
    expect(source).not.toContain('className="border-t border-border/60 pt-3"');
  });

  test("keeps the empty-state copy at popover scale", () => {
    expect(source).toContain('<EmptyTitle className="text-sm">No saved prompts</EmptyTitle>');
    expect(source).toContain('<EmptyDescription className="text-xs">');
  });
});
