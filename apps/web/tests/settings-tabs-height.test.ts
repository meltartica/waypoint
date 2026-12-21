//! Settings keeps its collapsible multi-row tab selector, with tab, collapse and action
//! button heights matching the dashboard range bar (32px).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const settings = readFileSync("apps/web/src/pages/Settings.tsx", "utf8");

describe("settings tab bar height", () => {
  test("keeps the collapsible wrapping tab selector with date-selector sizing and animation", () => {
    expect(settings).toContain('"group-data-horizontal/tabs:h-auto grid h-auto w-full auto-rows-[2rem] grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-1 px-[3px] py-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] [will-change:transform]"');
    expect(settings).toContain('"h-[25px] w-full min-w-0 self-center justify-center px-2 text-xs transition-colors duration-150 sm:px-3 sm:text-sm"');
    expect(settings).toContain("[contain:layout_paint] [will-change:height]");
    expect(settings).toContain("[will-change:transform]");
    expect(settings).toContain("transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]");
    expect(settings).not.toContain("opacity-0");
    expect(settings).toContain("translateY(-${tabRowOf[activeTab] * 36}px)");
    expect(settings).toContain("measureTabRows");
    expect(settings).toContain('aria-label={tabsCollapsed ? "Expand setting tabs" : "Collapse setting tabs"}');
  });

  test("collapse, save, discard and reset buttons are 32px tall", () => {
    expect(settings).toContain('className="size-8 shrink-0"');
    expect(settings).toContain('className="h-8 rounded-full px-3"');
    expect(settings).not.toContain("sm:h-7");
    expect(settings).not.toContain("size-10");
    expect(settings).not.toContain("size-9 shrink-0");
  });
});
