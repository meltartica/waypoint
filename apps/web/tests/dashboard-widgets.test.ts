/**
 * Dashboard widget layout normalization and reorder/toggle/hide ops.
 * A stored layout must tolerate hidden widgets, missing widgets and junk
 * values without losing the rest of the operator's arrangement.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DASHBOARD_LAYOUT_KEY,
  DASHBOARD_WIDGETS,
  defaultDashboardLayout,
  isDashboardLayoutCustom,
  moveDashboardWidget,
  normalizeDashboardLayout,
  toggleDashboardWidgetHidden,
  toggleDashboardWidgetSpan,
} from "../src/lib/dashboard-layout";

describe("dashboard widget layout", () => {
  test("defaults all widgets to the existing two-column arrangement", () => {
    const layout = defaultDashboardLayout();
    expect(layout.order).toEqual(["usage", "models", "users", "requests", "audit", "errors"]);
    expect(layout.order.indexOf("errors")).toBe(layout.order.indexOf("audit") + 1);
    expect(Object.values(layout.spans).every((span) => span === "half")).toBe(true);
    expect(layout.hidden).toEqual([]);
    expect(isDashboardLayoutCustom(layout)).toBe(false);
    expect(DASHBOARD_LAYOUT_KEY).toBe("waypoint.dashboard.widgets.v1");
  });

  test("normalizes missing, unknown, duplicate and malformed entries", () => {
    expect(normalizeDashboardLayout(null).order).toEqual([...DASHBOARD_WIDGETS]);
    expect(normalizeDashboardLayout(null).hidden).toEqual([]);
    expect(normalizeDashboardLayout({ order: "nope", spans: 4 }).order).toEqual([...DASHBOARD_WIDGETS]);
    const layout = normalizeDashboardLayout({
      order: ["audit", "future", "models", "audit"],
      spans: { audit: "full", models: "huge", future: "full" },
      hidden: ["users", "future", "users", 7],
    });
    expect(layout.order).toEqual(["audit", "models", "usage", "users", "requests", "errors"]);
    expect(layout.spans.audit).toBe("full");
    expect(layout.spans.models).toBe("half");
    expect("future" in layout.spans).toBe(false);
    expect(layout.hidden).toEqual(["users"]);
  });

  test("old stored layouts without hidden fields keep every widget visible", () => {
    const layout = normalizeDashboardLayout({
      order: ["models", "usage", "users", "requests", "audit"],
      spans: { models: "full" },
    });
    expect(layout.hidden).toEqual([]);
    expect(layout.order[0]).toBe("models");
    expect(layout.order.at(-1)).toBe("errors");
    expect(layout.spans.errors).toBe("half");
    expect(layout.spans.models).toBe("full");
  });

  test("hidden widgets keep their place while visible widgets move", () => {
    const layout = normalizeDashboardLayout({
      order: ["usage", "users", "models", "audit", "requests"],
      spans: {},
    });
    const moved = moveDashboardWidget(layout, "requests", "usage");
    expect(moved.order).toEqual(["requests", "usage", "users", "models", "audit", "errors"]);
    const back = moveDashboardWidget(moved, "usage", "audit");
    expect(back.order).toEqual(["requests", "users", "models", "audit", "usage", "errors"]);
    expect(moveDashboardWidget(layout, "usage", "usage")).toBe(layout);
    expect(moveDashboardWidget(layout, "requests", "requests")).toBe(layout);
  });

  test("toggles span and hidden state and reports a custom layout", () => {
    const layout = defaultDashboardLayout();
    const full = toggleDashboardWidgetSpan(layout, "usage");
    expect(full.spans.usage).toBe("full");
    expect(isDashboardLayoutCustom(full)).toBe(true);
    expect(toggleDashboardWidgetSpan(full, "usage").spans.usage).toBe("half");

    const hidden = toggleDashboardWidgetHidden(layout, "audit");
    expect(hidden.hidden).toEqual(["audit"]);
    expect(hidden.order).toEqual(layout.order);
    expect(hidden.spans).toEqual(layout.spans);
    expect(isDashboardLayoutCustom(hidden)).toBe(true);
    const shown = toggleDashboardWidgetHidden(hidden, "audit");
    expect(shown.hidden).toEqual([]);
    expect(isDashboardLayoutCustom(shown)).toBe(false);
  });

  test("dashboard interval and refresh button refresh outcome stats", () => {
    const page = readFileSync("apps/web/src/pages/Dashboard.tsx", "utf8");
    expect(page).toContain("refetch: refetchOutcomes");
    const timer = page.slice(page.indexOf("setInterval"), page.indexOf("60_000"));
    expect(timer).toContain("void refetchOutcomes()");
    const refresh = page.slice(page.indexOf("onClick={() => {"), page.indexOf("disabled={isFetching}"));
    expect(refresh).toContain("void refetchOutcomes()");
    const graph = readFileSync("apps/web/src/components/outcome-graph.tsx", "utf8");
    expect(graph).toContain('to="/errors"');
    expect(graph).toContain("Show more");
    expect(graph).not.toContain("View errors");
    expect(graph).not.toContain("Total outcomes");
    expect(graph).toContain("statuses.map((status) =>");
    expect(graph).toContain("status.code");
    expect(graph).toContain("status.category");
    expect(graph).toContain("status.label");
    expect(graph).toContain("status.count.toLocaleString()");
    expect(graph).toContain("shareLabel(status.share)");
    expect(graph).not.toContain("recharts");
    expect(graph).not.toContain("ChartContainer");
    expect(graph).not.toContain("totalsOf");
    expect(graph).not.toContain("mt-3 flex flex-wrap gap-x-4");
    const rail = readFileSync("apps/web/src/components/outcome-rail.tsx", "utf8");
    expect(rail).toContain('className="flex h-20 items-stretch gap-[3px]"');
    expect(rail).toContain("bottom-[calc(100%+8px)]");
    expect(rail).not.toContain("recharts");
    expect(rail).not.toContain("ChartContainer");
    expect(rail).not.toContain("mt-3 flex flex-wrap gap-x-4");
    expect(page).toContain("statuses={outcomes?.statuses ?? []}");
  });

  test("dashboard gates edit controls behind edit mode and supports hiding widgets", () => {
    const page = readFileSync("apps/web/src/pages/Dashboard.tsx", "utf8");
    const widget = readFileSync("apps/web/src/components/dashboard-widget.tsx", "utf8");
    const audit = readFileSync("apps/web/src/components/recent-audit-rows.tsx", "utf8");
    expect(page).toContain("moveDashboardWidget");
    expect(page).toContain("toggleDashboardWidgetSpan");
    expect(page).toContain("toggleDashboardWidgetHidden");
    expect(page).toContain("Reset dashboard layout");
    expect(page).toContain("Customize dashboard");
    expect(page).toContain("Done editing dashboard");
    expect(page).not.toContain("Editing layout.");
    expect(page).not.toContain("Drag to reorder");
    expect(page).toContain('className={editing ? "inline" : "hidden sm:inline"}');
    expect(page).toContain("sm:border sm:border-border sm:bg-background");
    expect(page).toContain("layout.hidden.includes(id)");
    expect(page).toContain('title="Usage over time"');
    expect(page).toContain('title="Request log"');
    expect(page).not.toContain('meta="Newest 50"');
    expect(page).toContain('title="Audit log"');
    expect(page).toContain('title="Errors"');
    expect(page).toContain("useOutcomeStats(range)");
    expect(page).not.toContain(">Details<");
    expect(page).not.toContain('className="hidden lg:block"');
    expect(page).not.toContain("—");
    expect(audit).not.toContain("no field detail");
    expect(audit).toContain('to="/audit"');
    expect(widget).toContain("GripVertical");
    expect(widget).toContain("draggable");
    expect(widget).toContain("@4xl/main:col-span-2");
    expect(widget).toContain("Make ${title} full width");
    expect(widget).toContain("Make ${title} half width");
    expect(widget).toContain("Hide ${title}");
    expect(widget).toContain("Show ${title}");
    expect(widget).toContain("editing && hidden");
    expect(page).toContain("useSettings()");
    expect(page).toContain("{ dashboardLayout: normalized }");
    expect(page).toContain("document.visibilityState !== \"visible\"");
    expect(page).toContain("60_000");
    expect(page).toContain("border-0 px-0 sm:h-8 sm:w-auto sm:gap-1.5 sm:border");
  });
});
