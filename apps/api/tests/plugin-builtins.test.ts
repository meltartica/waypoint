//! Built-ins are the first-party shelf: every one must be a valid manifest, uniquely identified, and
//! installable without a database row. The interactive bundle is what teaches the model the html
//! fence the chat renderer turns into a sandboxed app.
import { describe, expect, test } from "bun:test";
import { BUILTIN_PLUGINS, builtinManifest, findBuiltinPlugin } from "../src/services/plugin-builtins";
import { manifestSchema } from "../src/services/plugin-manifest";

describe("built-in plugins", () => {
  test("are a unique, non-empty set", () => {
    expect(BUILTIN_PLUGINS.length).toBeGreaterThanOrEqual(4);
    expect(new Set(BUILTIN_PLUGINS.map((plugin) => plugin.id)).size).toBe(BUILTIN_PLUGINS.length);
    expect(BUILTIN_PLUGINS.every((plugin) => plugin.skills.length > 0)).toBe(true);
  });

  test("all produce valid installable manifests", () => {
    for (const plugin of BUILTIN_PLUGINS) {
      expect(manifestSchema.safeParse(builtinManifest(plugin)).success).toBe(true);
    }
  });

  test("the UI playground teaches the interactive html contract", () => {
    const playground = findBuiltinPlugin("builtin:ui-playground");
    expect(playground).not.toBeNull();
    expect(playground?.skills.some((skill) => skill.content.includes("fenced block tagged html"))).toBe(true);
  });

  test("Aurora is the first theme extension", () => {
    const aurora = findBuiltinPlugin("builtin:aurora-theme");
    expect(aurora?.theme?.primary).toBe("#8b5cf6");
    expect(aurora?.theme?.radius).toBe("0.9rem");
    expect(aurora?.theme?.sidebar).toBe("#0f0a1c");
    expect(aurora?.theme?.sidebarAccent).toBe("#241a38");
  });

  test("the UI playground also declares a sidebar page and a setting", () => {
    const playground = findBuiltinPlugin("builtin:ui-playground");
    expect(playground?.ui?.sidebar[0]?.page).toBe("playground");
    expect(playground?.ui?.pages[0]?.body).toContain("{{density}}");
    expect(playground?.ui?.settings[0]?.key).toBe("density");
  });
});
