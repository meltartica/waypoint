/**
 * Who may open the console.
 *
 * One predicate, three consumers: the console shell's guard, the chat sidebar's "Back to
 * Console" link, and (via the role templates) the account-creation form. They disagreeing
 * is the bug this file prevents - a link that leads to a shell that refuses to render, or a
 * shell that renders for an account whose every page answers 403.
 *
 * The legacy clause matters more than it looks: a permission added later is not granted to
 * a custom role unless it holds the wildcard, so requiring `console.access` alone would have
 * locked every existing hand-built role out of the dashboard on the day it shipped.
 */
import { describe, expect, test } from "bun:test";
import { canUseConsole, ROLE_TEMPLATES, PERMISSIONS, SYSTEM_ROLE_IDS } from "@waypoint/types";
import { roleSeedPatch } from "../src/services/roles-seed.js";

describe("canUseConsole", () => {
  test("the wildcard is access, like everywhere else", () => {
    expect(canUseConsole(["*"])).toBe(true);
  });

  test("the explicit permission is access on its own", () => {
    expect(canUseConsole(["console.access"])).toBe(true);
  });

  test("a page-level console permission is access, for roles built before it existed", () => {
    for (const key of ["usage.view", "accounts.view", "models.view", "quota.view", "mcp.view", "users.view"]) {
      expect(canUseConsole([key])).toBe(true);
    }
  });

  test("nothing console-shaped means no console", () => {
    expect(canUseConsole([])).toBe(false);
    // `mcp.invoke` is a capability, not a page: it grants no view anywhere.
    expect(canUseConsole(["mcp.invoke"])).toBe(false);
  });
});

describe("the role templates", () => {
  test("a chat-only role exists, grants nothing and therefore has no console", () => {
    const chat = ROLE_TEMPLATES.find((t) => t.id === "chat");
    expect(chat).toBeDefined();
    expect(chat!.label).toBe("Chat");
    expect(chat!.permissions).toEqual([]);
    expect(canUseConsole(chat!.permissions)).toBe(false);
  });

  test("the seed advances the legacy Chat only label but keeps operator renames", () => {
    const chat = { id: "chat", label: "Chat" };
    expect(roleSeedPatch(chat, { system: true, label: "Chat only" })).toEqual({ label: "Chat" });
    expect(roleSeedPatch(chat, { system: false, label: "Chat only" })).toEqual({
      system: true,
      label: "Chat",
    });
    expect(roleSeedPatch(chat, { system: true, label: "Concierge" })).toBeNull();
    expect(roleSeedPatch(chat, { system: true, label: "Chat" })).toBeNull();
    expect(roleSeedPatch({ id: "viewer", label: "Viewer" }, { system: true, label: "Chat only" })).toBeNull();
  });

  test("every other seeded role can use the console", () => {
    for (const template of ROLE_TEMPLATES.filter((t) => t.id !== "chat")) {
      expect(canUseConsole(template.permissions)).toBe(true);
    }
  });

  test("the seeded ids and the templates cannot drift apart", () => {
    expect(SYSTEM_ROLE_IDS).toEqual(ROLE_TEMPLATES.map((t) => t.id));
  });

  test("console.access is in the catalog, so a role can be granted it deliberately", () => {
    expect(PERMISSIONS.some((p) => p.key === "console.access")).toBe(true);
  });
});
