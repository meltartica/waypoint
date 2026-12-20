/**
 * Plugins are a first-class chat-shell page: a saved shelf, a public library, create/edit, public
 * sharing, manifest copy and install. The route and sidebar entry are what make it reachable.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const page = readFileSync("apps/web/src/pages/Plugins.tsx", "utf8");
const hooks = readFileSync("apps/web/src/hooks/usePlugins.ts", "utf8");
const app = readFileSync("apps/web/src/chat-app.tsx", "utf8");
const history = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");

describe("the plugins page", () => {
  test("has saved and shared shelves", () => {
    expect(page).toContain('title="Saved"');
    expect(page).toContain('title="Library"');
    expect(page).toContain("<PluginCard");
  });

  test("can share, copy and install", () => {
    expect(page).toContain("Share this plugin");
    expect(page).toContain("Manifest copied");
    expect(page).toContain("Installed ${result.plugin.name}");
    expect(hooks).toContain("/install");
  });

  test("a library row becomes installed after the copy lands", () => {
    const card = readFileSync("apps/web/src/components/plugin-card.tsx", "utf8");
    expect(card).toContain("plugin.installed");
    expect(card).toContain("Installed");
  });

  test("is reachable from the chat shell", () => {
    expect(app).toContain('path="plugins"');
    expect(history).toContain("onOpenPlugins");
  });

  test("installs in their own layer, not as loose Skills", () => {
    const skillsRoute = readFileSync("apps/api/src/routes/skills.ts", "utf8");
    const install = readFileSync("apps/api/src/services/plugin-install.ts", "utf8");
    expect(skillsRoute).toContain("pluginId: null");
    expect(install).toContain("pluginId: copy.id");
  });

  test("can apply and reset a plugin theme", () => {
    expect(page).toContain("applyPluginTheme");
    expect(page).toContain("Reset theme");
  });

  test("can add a sidebar entry, a page and settings without code", () => {
    const pluginPage = readFileSync("apps/web/src/pages/PluginPage.tsx", "utf8");
    expect(app).toContain('path="plugins/:id/:page?"');
    expect(history).toContain("pluginNav");
    expect(history).toContain("onOpenPluginPage");
    expect(pluginPage).toContain("<Markdown");
    expect(pluginPage).toContain("PluginSettingsFields");
    expect(hooks).toContain('api.get("/plugins/ui")');
  });

  test("the create/edit drawer scrolls its body, not the whole sheet", () => {
    expect(page).toContain("min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3 sm:-mx-2 sm:px-2 sm:py-0");
    expect(page).not.toContain("max-h-[85dvh] overflow-y-auto");
  });

  test("exposes declared plugin settings under the chat settings pages", () => {
    const settings = readFileSync("apps/web/src/pages/ChatSettings.tsx", "utf8");
    expect(settings).toContain("PluginSettingsPanel");
    expect(app).toContain('path="settings/plugins"');
  });
});
