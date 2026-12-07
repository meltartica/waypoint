/**
 * A theme plugin writes a small allow-listed token set onto the document root. The sync component is
 * mounted in BOTH shells, so the choice follows the person across the chat and console origins.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const theme = readFileSync("apps/web/src/components/plugin-theme.tsx", "utf8");
const layout = readFileSync("apps/web/src/components/Layout.tsx", "utf8");
const consoleLayout = readFileSync("apps/web/src/components/console-layout.tsx", "utf8");

describe("plugin themes", () => {
  test("apply only known CSS variables and can be cleared", () => {
    expect(theme).toContain("applyPluginTheme");
    expect(theme).toContain('background: "--background"');
    expect(theme).toContain('sidebar: "--sidebar"');
    expect(theme).toContain('sidebarAccent: "--sidebar-accent"');
    expect(theme).toContain("root.style.removeProperty(cssVar)");
  });

  test("sync in both shells", () => {
    expect(theme).toContain("usePlugin(stored?.pluginId");
    expect(layout).toContain("<PluginTheme");
    expect(consoleLayout).toContain("<PluginTheme");
  });
});
