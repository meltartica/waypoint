/**
 * Theme select reuses the toolbar radio dropdown from the Requests date picker
 * and renders an icon for System, Light and Dark.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const menu = readFileSync("apps/web/src/components/toolbar-radio-menu.tsx", "utf8");
const nav = readFileSync("apps/web/src/components/nav-user.tsx", "utf8");

describe("theme selector", () => {
  test("toolbar radio menu supports per-option icons", () => {
    expect(menu).toContain("icon?: ReactNode");
    expect(menu).toContain("{option.icon}");
    expect(menu).toContain("cn(\"gap-1.5 px-2.5 text-xs sm:text-sm\", triggerClassName)");
  });

  test("theme choices carry Monitor/Sun/Moon icons in the shared dropdown", () => {
    expect(nav).toContain('{ value: "system", short: "System", Icon: MonitorIcon }');
    expect(nav).toContain('{ value: "light", short: "Light", Icon: SunIcon }');
    expect(nav).toContain('{ value: "dark", short: "Dark", Icon: MoonIcon }');
    expect(nav).toContain("icon: <Icon className=\"size-4\" />");
    expect(nav).toContain("<ToolbarRadioMenu");
    expect(nav).toContain("icon={<currentTheme.Icon className=\"size-3.5\" />}");
  });

  test("desktop profile menu keeps the three-icon selector while mobile uses the dropdown", () => {
    expect(nav).toContain('role="group"');
    expect(nav).toContain('aria-label="Theme"');
    expect(nav).toContain('currentTheme.value === value && "bg-background text-foreground shadow-sm"');
    const mobileStart = nav.indexOf("DrawerContent");
    const desktopStart = nav.indexOf('role="group"');
    expect(mobileStart).toBeGreaterThan(0);
    expect(desktopStart).toBeGreaterThan(mobileStart);
    // Mobile drawer renders the shared dropdown element ({themeMenu}); desktop renders buttons.
    expect(nav.slice(mobileStart, desktopStart)).toContain("{themeMenu}");
    expect(nav).toContain("const themeMenu = (");
    expect(nav.slice(nav.indexOf("const themeMenu = ("), desktopStart)).toContain("<ToolbarRadioMenu");
  });
});
