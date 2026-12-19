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

describe("mobile chat sidebar", () => {
  const sidebar = readFileSync("apps/web/src/components/chat-sidebar.tsx", "utf8");
  const layout = readFileSync("apps/web/src/components/Layout.tsx", "utf8");

  test("closes the sheet on conversation and navigation actions", () => {
    const normalized = sidebar.replace(/\r\n/g, "\n");
    expect(sidebar).toContain("if (isMobile) setOpenMobile(false)");
    expect(normalized).toContain("const openConversation = (id: string | null) => {\n    closeMobile()");
    expect(sidebar).toContain("onNew={() => openConversation(null)}");
    expect(sidebar).toContain('onOpenTasks={() => go("/tasks")}');
    expect(sidebar).toContain('onOpenSkills={() => go("/skills")}');
    expect(sidebar).toContain('onOpenPlugins={() => go("/plugins")}');
    expect(sidebar).toContain("onOpenPluginPage={(id, page) => go(`/plugins/${id}/${page}`)}");
    expect(sidebar).toContain('onOpenSettings={() => go("/settings/instructions")}');
    expect(sidebar).toContain('render={<Link to="/" onClick={closeMobile} />}');
  });

  test("enlarges the mobile sidebar trigger to a comfortable touch target", () => {
    expect(layout).toContain('<SidebarTrigger className="-ml-1 shrink-0 max-md:size-10" />');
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
