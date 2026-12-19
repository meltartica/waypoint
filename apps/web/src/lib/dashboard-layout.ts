/**
 * Dashboard widget layout: order, span and visibility, persisted in localStorage.
 *
 * Every input is normalized against the known widgets, so an old or hand-edited
 * layout can never drop, duplicate or invent a section.
 */
export const DASHBOARD_WIDGETS = ["usage", "models", "users", "requests", "audit", "errors"] as const

export type DashboardWidgetId = (typeof DASHBOARD_WIDGETS)[number]
export type DashboardWidgetSpan = "half" | "full"

export type DashboardWidgetLayout = {
  order: DashboardWidgetId[]
  spans: Record<DashboardWidgetId, DashboardWidgetSpan>
  hidden: DashboardWidgetId[]
}

export const DASHBOARD_LAYOUT_KEY = "waypoint.dashboard.widgets.v1"

export function defaultDashboardLayout(): DashboardWidgetLayout {
  return {
    order: [...DASHBOARD_WIDGETS],
    spans: {
      usage: "half",
      models: "half",
      users: "half",
      requests: "half",
      audit: "half",
      errors: "half",
    },
    hidden: [],
  }
}

export function normalizeDashboardLayout(value: unknown): DashboardWidgetLayout {
  const fallback = defaultDashboardLayout()
  const input =
    value && typeof value === "object"
      ? (value as { order?: unknown; spans?: unknown; hidden?: unknown })
      : {}
  const known = new Set<string>(DASHBOARD_WIDGETS)
  const order: DashboardWidgetId[] = []
  if (Array.isArray(input.order)) {
    for (const id of input.order) {
      if (typeof id === "string" && known.has(id) && !order.includes(id as DashboardWidgetId)) {
        order.push(id as DashboardWidgetId)
      }
    }
  }
  for (const id of DASHBOARD_WIDGETS) {
    if (!order.includes(id)) order.push(id)
  }
  const rawSpans =
    input.spans && typeof input.spans === "object"
      ? (input.spans as Record<string, unknown>)
      : {}
  for (const id of DASHBOARD_WIDGETS) {
    if (rawSpans[id] === "full") fallback.spans[id] = "full"
  }
  const hidden: DashboardWidgetId[] = []
  if (Array.isArray(input.hidden)) {
    for (const id of input.hidden) {
      if (typeof id === "string" && known.has(id) && !hidden.includes(id as DashboardWidgetId)) {
        hidden.push(id as DashboardWidgetId)
      }
    }
  }
  return { order, spans: fallback.spans, hidden }
}

export function moveDashboardWidget(
  layout: DashboardWidgetLayout,
  from: DashboardWidgetId,
  to: DashboardWidgetId,
): DashboardWidgetLayout {
  if (from === to) return layout
  const fromIndex = layout.order.indexOf(from)
  const toIndex = layout.order.indexOf(to)
  if (fromIndex < 0 || toIndex < 0) return layout
  const order = [...layout.order]
  order.splice(fromIndex, 1)
  order.splice(toIndex, 0, from)
  return { ...layout, order }
}

export function toggleDashboardWidgetSpan(
  layout: DashboardWidgetLayout,
  id: DashboardWidgetId,
): DashboardWidgetLayout {
  const span: DashboardWidgetSpan = layout.spans[id] === "full" ? "half" : "full"
  return { ...layout, spans: { ...layout.spans, [id]: span } }
}

export function toggleDashboardWidgetHidden(
  layout: DashboardWidgetLayout,
  id: DashboardWidgetId,
): DashboardWidgetLayout {
  const hidden = layout.hidden.includes(id)
    ? layout.hidden.filter((widgetId) => widgetId !== id)
    : [...layout.hidden, id]
  return { ...layout, hidden }
}

export function isDashboardLayoutCustom(layout: DashboardWidgetLayout): boolean {
  const base = defaultDashboardLayout()
  return (
    layout.order.some((id, index) => id !== base.order[index]) ||
    DASHBOARD_WIDGETS.some((id) => layout.spans[id] !== base.spans[id]) ||
    layout.hidden.length > 0
  )
}
