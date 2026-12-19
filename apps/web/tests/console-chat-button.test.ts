/**
 * The chat shell's sidebar CTA uses the standard shadcn `Button`; the console
 * header no longer carries a Chat button (chat is reachable from the sidebar).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const consoleLayout = readFileSync("apps/web/src/components/console-layout.tsx", "utf8");
const chatHistory = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");

describe("chat entry buttons", () => {
  test("the console header has no Chat button", () => {
    expect(consoleLayout).not.toContain("MessagesSquareIcon");
    expect(consoleLayout).not.toContain('documentUrl("chat", "/")');
    expect(consoleLayout).not.toContain("leaveDocument");
  });

  test("New chat is the standard shadcn button, not a custom secondary pill", () => {
    expect(chatHistory).toContain('<Button className="min-w-0 flex-1 gap-1.5" onClick={onNew}>');
    expect(chatHistory).toContain("New chat");
  });
});
