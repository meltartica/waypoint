/**
 * Leaving the current chat has to leave it on screen too.
 *
 * Archiving the open conversation was only a sidebar-row change: the archived thread stayed open
 * with no row pointing at it. The archive now starts a fresh chat once the mutation succeeds.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rememberIncognitoReturn, takeIncognitoReturn } from "../src/lib/incognito-mode";

const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const history = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");

describe("archiving the open conversation", () => {
  test("starts a new chat after the archive succeeds", () => {
    expect(history).toContain("if (archived && id === activeId) onNew()");
  });
});

describe("sidebar section state", () => {
  test("marks the page currently open", () => {
    expect(history).toContain('pathname.startsWith("/tasks")');
    expect(history).toContain('pathname.startsWith("/skills")');
    expect(history).toContain('pathname.startsWith("/plugins")');
  });
});

describe("incognito", () => {
  test("does not announce the mode with a toast", () => {
    expect(chat).not.toContain("Incognito: nothing is saved to your history.");
  });

  test("centres its empty-state description", () => {
    expect(chat).toContain("max-w-sm text-center text-sm");
  });

  test("uses the anonymous mask, not the eye-off glyph", () => {
    expect(chat).toContain("VenetianMask");
    expect(chat).not.toContain("EyeOff");
  });

  test("remembers the chat it was opened from, once", () => {
    rememberIncognitoReturn("conversation-1");
    expect(takeIncognitoReturn()).toBe("conversation-1");
    expect(takeIncognitoReturn()).toBeNull();
    expect(chat).toContain("rememberIncognitoReturn(conversationId)");
    expect(chat).toContain("takeIncognitoReturn()");
  });
});
