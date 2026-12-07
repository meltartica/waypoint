/**
 * Both shells have a real shadcn `Button` for entering chat: the console's header CTA and the chat
 * sidebar's New chat stay on the same component, so their scale and states match.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const consoleLayout = readFileSync("apps/web/src/components/console-layout.tsx", "utf8");
const chatHistory = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");

describe("chat entry buttons", () => {
  test("the console header uses a shadcn Button and the leave transition", () => {
    expect(consoleLayout).toContain("<Button");
    expect(consoleLayout).toContain('leaveDocument(documentUrl("chat", "/"))');
    expect(consoleLayout).toContain("MessagesSquareIcon");
  });

  test("New chat is the standard shadcn button, not a custom secondary pill", () => {
    expect(chatHistory).toContain('<Button className="min-w-0 flex-1 gap-1.5" onClick={onNew}>');
    expect(chatHistory).toContain("New chat");
  });
});
