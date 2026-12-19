/**
 * The chat composer attaches and explains context from one control. The old
 * separate plus menu, context ring menu and saved-prompt shelf are gone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const quickChat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const conversations = readFileSync("apps/web/src/hooks/useConversations.ts", "utf8");
const apiRoutes = readFileSync("apps/api/src/routes/conversations.ts", "utf8");

describe("composer attach and context menu", () => {
  test("one component merges the plus button, context ring, and shared drawer", () => {
    expect(quickChat).toContain("function ComposerMenu(");
    expect(quickChat).toContain('aria-label={`Attach files or view context usage (${pctLabel})`}');
    expect(quickChat).toContain("<DrawerTitle>Attach & context</DrawerTitle>");
    expect(quickChat).toContain("<circle cx=\"14\" cy=\"14\" r=\"13\"");
    expect(quickChat).toContain('className="relative ms-auto rounded-full border-0 p-0"');
    expect(quickChat).toContain("contextRatio * 81.68");
    expect(quickChat).toContain("<Plus className=\"relative size-3.5\" />");
    expect(quickChat).not.toContain("function PlusMenu(");
    expect(quickChat).not.toContain("function ContextMenu(");
  });

  test("saved prompts are removed from the UI, hooks, and API", () => {
    expect(quickChat).not.toContain("Saved prompts");
    expect(quickChat).not.toContain("useSavedPrompts");
    expect(conversations).not.toContain("useSavedPrompts");
    expect(conversations).not.toContain("SavedPrompt");
    expect(apiRoutes).not.toContain("/prompts/all");
  });
});
