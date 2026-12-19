/**
 * Mobile console navigation: the sidebar is a full-screen sheet with a close
 * button, and its search palette indexes pages, providers, and settings.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const sidebar = readFileSync("apps/web/src/components/ui/sidebar.tsx", "utf8");
const command = readFileSync("apps/web/src/components/ui/command.tsx", "utf8");
const appSidebar = readFileSync("apps/web/src/components/app-sidebar.tsx", "utf8");
const chatSidebar = readFileSync("apps/web/src/components/chat-sidebar.tsx", "utf8");
const navMain = readFileSync("apps/web/src/components/nav-main.tsx", "utf8");
const search = readFileSync("apps/web/src/components/console-search.tsx", "utf8");

describe("mobile console navigation", () => {
  test("mobile sidebar is a full-screen overlay with custom header buttons", () => {
    expect(sidebar).toContain("w-full! max-w-none!");
    expect(sidebar).toContain("[&>button]:hidden");
    expect(appSidebar).toContain("<PanelLeftCloseIcon");
    expect(appSidebar).toContain('aria-label="Collapse sidebar"');
    expect(appSidebar).toContain('aria-label="Search console"');
    expect(appSidebar).toContain("max-md:size-10");
    expect(chatSidebar).toContain('aria-label="Collapse sidebar"');
    const navMain = readFileSync("apps/web/src/components/nav-main.tsx", "utf8");
    const navSecondary = readFileSync("apps/web/src/components/nav-secondary.tsx", "utf8");
    expect(navMain).toContain("onClick={() => setOpenMobile(false)}");
    expect(navSecondary).toContain("const close = () => setOpenMobile(false)");
    expect(sidebar).toContain('overscroll-contain');
  });

  test("sidebar exposes the console search trigger and dialog", () => {
    expect(appSidebar).toContain("<ConsoleSearchDialog");
    expect(appSidebar).toContain('url: "/account"');
    expect(appSidebar).toContain('url: "/settings/keys"');
  });

  test("search indexes providers and settings destinations", () => {
    expect(search).toContain("useProviders");
    expect(search).toContain("/settings/instance");
    expect(search).toContain("`/providers/${provider.name.replace(/_/g, \"-\")}`");
    expect(search).toContain("`/settings?tab=${encodeURIComponent(group)}`");
    expect(search).toContain("Search pages, providers, settings...");
    expect(search).toContain("max-w-[45%] truncate tracking-normal");
    expect(search).toContain('text-sm tracking-normal');
    expect(search).toContain("showCloseButton");
    expect(search).toContain('wrapperClassName="pe-10"');
    expect(search).toContain("[&_[data-slot=dialog-close]]:top-2.5!");
    const layout = readFileSync("apps/web/src/components/console-layout.tsx", "utf8");
    expect(layout).toContain('className="h-dvh overflow-hidden md:h-[calc(100dvh-1rem)]"');
  });

  test("mobile search is a top-anchored popup and pages are card tiles", () => {
    expect(command).toContain("max-md:top-4!");
    expect(command).toContain("max-md:h-[calc(100dvh-2rem)]!");
    expect(command).not.toContain("max-md:rounded-none!");
    expect(search).toContain("max-md:max-h-none!");
    expect(navMain).toContain("grid grid-cols-3 gap-2");
    expect(navMain).toContain("rounded-xl border border-border/60 bg-muted p-3");
  });
});
