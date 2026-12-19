import { useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { hasPermission } from "@waypoint/types"
import { Check, Pencil, RefreshCw, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader } from "@/components/section"
import { DashboardWidget } from "@/components/dashboard-widget"
import { StatStrip, Stat } from "@/components/stat-strip"
import { UsageOverTime } from "@/components/usage-over-time"
import { RangeSelector } from "@/components/range-selector"
import { UsageByModelCards } from "@/components/usage-by-model-cards"
import { UsageByUserCards } from "@/components/usage-by-user-cards"
import { RequestPulse } from "@/components/request-pulse"
import { RecentRequestRows } from "@/components/recent-request-rows"
import { RecentAuditRows, type RecentAuditRow } from "@/components/recent-audit-rows"
import { OutcomeGraph } from "@/components/outcome-graph"
import {
  useAnalytics,
  useMe,
  useOutcomeStats,
  useRequests,
  useSettings,
  useUpdateSettings,
  type UsageRange,
} from "@/hooks/useApi"
import { toast } from "@/lib/notify"
import {
  DASHBOARD_LAYOUT_KEY,
  defaultDashboardLayout,
  isDashboardLayoutCustom,
  moveDashboardWidget,
  normalizeDashboardLayout,
  toggleDashboardWidgetHidden,
  toggleDashboardWidgetSpan,
  type DashboardWidgetId,
  type DashboardWidgetLayout,
} from "@/lib/dashboard-layout"
import api from "@/lib/api"


/**
 * The usage surface. Every number on the page is derived from the same request
 * rows, so the page is one stack of sections over one range: the range selector
 * scopes all of them and lives on the page-title row rather than in a section of
 * its own.
 */
export default function Dashboard() {
  const [range, setRange] = useState<UsageRange>("days")
  const { data: me } = useMe()
  const isAdmin = me?.role === "admin"
  const canAudit = hasPermission(me?.permissions ?? [], "settings.manage")

  // Both queries keep the previous range's payload while the next one loads
  // (see useApi), so switching ranges updates the numbers in place instead of
  // blanking every figure, chart and table.
  const { data, isLoading, isFetching, isError, refetch } = useAnalytics(range, isAdmin)
  // The log is capped at the newest 200 rows for the selected range; the API
  // supports paging beyond that if the log needs to grow later.
  const {
    data: requestPage,
    isLoading: reqLoading,
    isError: reqError,
    refetch: refetchRequests,
  } = useRequests(range, 1, 200)
  const { data: auditRows, isLoading: auditLoading, refetch: refetchAudit } = useQuery({
    queryKey: ["dashboard-audit"],
    queryFn: () =>
      api.get("/audit", { params: { limit: 5 } }).then((r) => r.data.data as RecentAuditRow[]),
    enabled: canAudit,
    staleTime: 30_000,
  })
  const {
    data: outcomes,
    isLoading: outcomesLoading,
    isError: outcomesError,
    refetch: refetchOutcomes,
  } = useOutcomeStats(range)

  /*
   * The payload on screen lags the selector while a new range is in flight, so the chart's
   * granularity must follow the range the DATA was fetched for - otherwise day buckets would be
   * relabelled as months for a frame.
   */
  const payloadRange = useRef<UsageRange>(range)
  if (!isFetching) payloadRange.current = range
  const seriesUnit: "hour" | "day" | "month" =
    payloadRange.current === "hours" ? "hour" : payloadRange.current === "days" ? "day" : "month";

  const totals = data?.totals
  const byModel = data?.byModel ?? []
  const byUser = data?.byUser ?? []

  const { data: settings } = useSettings()
  const updateSettings = useUpdateSettings()
  const [storedLayout, setStoredLayout] = useState<DashboardWidgetLayout>(() => {
    try {
      const raw = window.localStorage.getItem(DASHBOARD_LAYOUT_KEY)
      return raw ? normalizeDashboardLayout(JSON.parse(raw)) : defaultDashboardLayout()
    } catch {
      return defaultDashboardLayout()
    }
  })
  const syncedSettings = useRef(false)
  useEffect(() => {
    if (!settings || syncedSettings.current) return
    syncedSettings.current = true
    const remote = (settings as { dashboardLayout?: unknown }).dashboardLayout
    if (remote !== undefined) {
      setStoredLayout(normalizeDashboardLayout(remote))
    } else if (isDashboardLayoutCustom(storedLayout)) {
      // Migrate a layout saved only in this browser before DB sync existed.
      updateSettings.mutate({ dashboardLayout: storedLayout })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings])
  const layout = normalizeDashboardLayout(storedLayout)
  const [editing, setEditing] = useState(false)
  const [draggedId, setDraggedId] = useState<DashboardWidgetId | null>(null)
  const [overId, setOverId] = useState<DashboardWidgetId | null>(null)
  const canSee = (id: DashboardWidgetId) =>
    id === "users" ? isAdmin : id === "audit" ? canAudit : true
  const visibleWidgets = layout.order.filter(
    (id) => canSee(id) && (editing || !layout.hidden.includes(id)),
  )
  const customLayout = isDashboardLayoutCustom(layout)
  const saveLayout = (next: DashboardWidgetLayout) => {
    const normalized = normalizeDashboardLayout(next)
    setStoredLayout(normalized)
    try {
      window.localStorage.setItem(DASHBOARD_LAYOUT_KEY, JSON.stringify(normalized))
    } catch {
      // Storage is only a fallback; the database copy is the synced source.
    }
    updateSettings.mutate(
      { dashboardLayout: normalized },
      {
        onError: (err: any) =>
          toast.error(err?.response?.data?.error?.message ?? "Could not save the dashboard layout."),
      },
    )
  }
  const resetLayout = () => {
    setDraggedId(null)
    setOverId(null)
    saveLayout(defaultDashboardLayout())
  }

  // Refresh the dashboard every minute while this tab is visible.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return
      void refetch()
      void refetchRequests()
      void refetchOutcomes()
      if (canAudit) void refetchAudit()
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [refetch, refetchRequests, refetchOutcomes, refetchAudit, canAudit])
  const stopEditing = () => {
    setEditing(false)
    setDraggedId(null)
    setOverId(null)
  }

  const widgetCommon = (id: DashboardWidgetId) => ({
    id,
    full: layout.spans[id] === "full",
    hidden: layout.hidden.includes(id),
    editing,
    dragging: draggedId === id,
    dragOver: overId === id,
    onDragStart: (widgetId: DashboardWidgetId) => setDraggedId(widgetId),
    onDragEnd: () => {
      setDraggedId(null)
      setOverId(null)
    },
    onDragOver: (widgetId: DashboardWidgetId) => setOverId(widgetId),
    onDrop: (targetId: DashboardWidgetId) => {
      if (draggedId && draggedId !== targetId) {
        saveLayout(moveDashboardWidget(layout, draggedId, targetId))
      }
      setDraggedId(null)
      setOverId(null)
    },
    onToggleSpan: () => saveLayout(toggleDashboardWidgetSpan(layout, id)),
    onToggleHidden: () => saveLayout(toggleDashboardWidgetHidden(layout, id)),
  })

  return (
    <div className="w-full space-y-8">
      {/* The range scopes every section below, so it belongs on the page-title
          row rather than in a section of its own. The spinner marks an in-flight
          refetch while the previous range's numbers stay on screen.

          On a phone the title row already holds the menu button, the page name
          and the bell: four range tabs there left the title truncated to "Over".
          So the slot keeps it from `sm` up, and the copy below carries it on a
          narrow screen. Two instances of one presentational component sharing
          the page's state, not two sources of truth. */}
      <PageHeaderActions>
        <div className="hidden items-center gap-2 sm:flex">
          <RangeSelector value={range} onChange={setRange} />
        </div>
        {editing && customLayout ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Reset dashboard layout"
            title="Reset layout"
            onClick={resetLayout}
          >
            <RotateCcw className="size-4" />
          </Button>
        ) : null}
        <Button
          variant={editing ? "default" : "outline"}
          size="sm"
          className="size-8 shrink-0 px-0 sm:h-8 sm:w-auto sm:gap-1.5 sm:px-2.5"
          aria-label={editing ? "Done editing dashboard" : "Customize dashboard"}
          aria-pressed={editing}
          title={editing ? "Done editing" : "Customize layout"}
          onClick={editing ? stopEditing : () => setEditing(true)}
        >
          {editing ? <Check className="size-4" /> : <Pencil className="size-4" />}
          <span className="hidden sm:inline">{editing ? "Done" : "Customize"}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label="Refresh dashboard"
          title="Refresh"
          onClick={() => {
            void refetch()
            void refetchOutcomes()
            if (canAudit) void refetchAudit()
          }}
        >
          <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
        </Button>
      </PageHeaderActions>

      <div className="flex items-center gap-2 sm:hidden">
        <RangeSelector value={range} onChange={setRange} fullWidth />
      </div>

      <Section>
        <SectionHeader title="Overview" />
        <StatStrip columns={4}>
          <Stat
            label="Cost"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                `$${(totals?.cost ?? 0).toFixed(4)}`
              )
            }
          />
          <Stat
            label="Requests"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.requests ?? 0)
              )
            }
          />
          <Stat
            label="Tokens"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.tokens ?? 0)
              )
            }
          />
          {/* Cache tokens are recorded per request and were never shown, so the
              one number that explains a falling cost-per-token was invisible.
              The share of prompt tokens it used to carry as a hint is gone: it
              was the only card with a second line, so the four figures stopped
              reading as a set, and it was the text that set the 140px card
              floor. The share is still available where it belongs, on the
              Prompt cache section below. */}
          <Stat
            label="Cache read"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.cacheReadTokens ?? 0)
              )
            }
          />
        </StatStrip>

      </Section>

      {editing ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-primary/30 bg-muted/30 px-3 py-2">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Pencil className="size-3.5 shrink-0" />
            Editing layout. Drag to reorder, use the arrows to resize, or use the eye to hide a widget.
          </p>
          <Button variant="outline" size="sm" className="h-7" onClick={stopEditing}>
            Done
          </Button>
        </div>
      ) : null}

      {visibleWidgets.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
          All widgets are hidden. Choose Customize to show them again.
        </p>
      ) : (
      <div className="grid min-w-0 gap-6 @4xl/main:grid-cols-2 @4xl/main:items-start [&>*]:min-w-0">
        {visibleWidgets.map((id) => {
          if (id === "usage") {
            return (
              <DashboardWidget key={id} {...widgetCommon(id)} title="Usage over time">
                <UsageOverTime
                  series={(data?.series ?? []) as any[]}
                  loading={isLoading}
                  unit={seriesUnit}
                />
              </DashboardWidget>
            )
          }
          if (id === "models") {
            return (
              <DashboardWidget key={id} {...widgetCommon(id)} title="Models">
                {/* Top five as cards; the long tail is one tap away rather than a sideways scroll. */}
                <UsageByModelCards rows={byModel} loading={isLoading} />
              </DashboardWidget>
            )
          }
          if (id === "users") {
            return (
              <DashboardWidget key={id} {...widgetCommon(id)} title="Users">
                <UsageByUserCards rows={byUser} loading={isLoading} />
              </DashboardWidget>
            )
          }
          if (id === "requests") {
            return (
              <DashboardWidget key={id} {...widgetCommon(id)} title="Request log">
                {/* The newest 50 requests as the pulse rail; the list below stays at five. */}
                <RequestPulse
                  rows={((requestPage?.items ?? []) as any[]).filter((row) => row.provider && row.provider !== "unknown").slice(0, 50)}
                  loading={reqLoading}
                />
                {reqError ? (
                  <p className="px-1 py-6 text-sm text-muted-foreground">Unable to load requests.</p>
                ) : (
                  <RecentRequestRows
                    rows={((requestPage?.items ?? []) as any[]).filter((row) => row.provider && row.provider !== "unknown")}
                    loading={reqLoading}
                    limit={5}
                  />
                )}
              </DashboardWidget>
            )
          }
          if (id === "errors") {
            return (
              <DashboardWidget key={id} {...widgetCommon(id)} title="Errors">
                <OutcomeGraph
                  series={outcomes?.series ?? []}
                  unit={outcomes?.unit ?? seriesUnit}
                  total={outcomes?.total ?? 0}
                  loading={outcomesLoading}
                  error={outcomesError}
                />
              </DashboardWidget>
            )
          }
          return (
            <DashboardWidget key={id} {...widgetCommon(id)} title="Audit log">
              <RecentAuditRows rows={auditRows ?? []} loading={auditLoading} />
            </DashboardWidget>
          )
        })}
      </div>
      )}
    </div>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
