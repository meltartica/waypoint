/**
 * Username rules, login identifier resolution, and server-defined avatar output.
 */
import { describe, expect, test } from "bun:test";
import { actorDisplayName, loginLookup, normalizeUsername } from "../src/services/user-profile.js";
import { generatedAvatar, userAvatar } from "../src/services/user-avatar.js";

describe("username profile rules", () => {
  test("normalizes and validates handles", () => {
    expect(normalizeUsername("  Alice_01 ")).toBe("alice_01");
    expect(normalizeUsername("bob.dev")).toBe("bob.dev");
    expect(normalizeUsername("ab")).toBeNull();
    expect(normalizeUsername("has space")).toBeNull();
    expect(normalizeUsername("user@example.com")).toBeNull();
    expect(normalizeUsername("UPPER!")).toBeNull();
  });

  test("login accepts email or username", () => {
    expect(loginLookup("  Foo@Example.com ")).toEqual({ email: "foo@example.com" });
    expect(loginLookup(" Alice_01 ")).toEqual({ username: "alice_01" });
    expect(loginLookup("   ")).toBeNull();
  });

  test("audit actor display prefers name, then @username, never email", () => {
    expect(actorDisplayName({ name: "Win", username: "win" })).toBe("Win");
    expect(actorDisplayName({ name: null, username: "win" })).toBe("@win");
    expect(actorDisplayName({ name: "", username: null })).toBe("Unknown user");
  });
});

describe("server-defined avatars", () => {
  test("generates a deterministic SVG data URI with the user's initial", () => {
    const first = generatedAvatar({ id: "user-1", name: "Win" });
    const second = generatedAvatar({ id: "user-1", name: "Win" });
    expect(first).toBe(second);
    expect(first.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(decodeURIComponent(first)).toContain(">W</text>");
  });

  test("prefers a stored custom avatar over the generated fallback", () => {
    const custom = "data:image/png;base64,AAAA";
    expect(userAvatar({ id: "u", name: "W", avatar: custom })).toBe(custom);
    expect(userAvatar({ id: "u", name: "W", avatar: null })).toContain("data:image/svg+xml");
  });
});
