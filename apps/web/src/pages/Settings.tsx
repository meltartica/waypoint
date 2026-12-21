import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useSearchParams } from "react-router-dom"
import { hasPermission } from "@waypoint/types"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SettingsSkeleton } from "@/components/page-skeletons"
import { Section, SectionHeader } from "@/components/section"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BudgetsSection } from "@/components/budgets-section"
import { LegalSection } from "@/components/legal-section"
import { RoutingCard } from "@/components/routing-card"
import { ChevronDown, ChevronUp, RotateCcw } from "lucide-react"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { useMe } from "@/hooks/useApi"
import api from "@/lib/api"

/* The one tab that does not come from the settings registry; see the `tabs` memo. */
const ALL_TAB = "All"
const BUDGETS_TAB = "Budgets"

/*
 * Legal is pinned too, and for the same reason: the terms and the privacy policy are content
 * rather than a tuning knob, so they have no place in the settings registry - but this is
 * where an operator looks for them, and the registry cannot produce them.
 */
const LEGAL_TAB = "Legal"

interface SettingRow {
  key: string
  value: string | number | boolean
  source: "database" | "default"
  type: "duration" | "number" | "boolean" | "string" | "choice"
  label: string
  group: string
  description: string
  unit: string | null
  min: number | null
  max: number | null
  default: string | number | boolean | null
  /** For `choice`: the values the server will accept, in the order to offer them. */
  options: Array<{ value: string; label: string }> | null
}

/**
 * A millisecond count in the largest unit that divides it exactly, or null when no unit fits.
 *
 * Unlike the bounds line, a value that does not divide exactly is left as the bare number the
 * operator would have to type, rather than rounded into a number that is not what is stored.
 */
function showMs(value: number): string | null {
  for (const [unit, factor] of [
    ["d", 86400000],
    ["h", 3600000],
    ["m", 60000],
    ["s", 1000],
  ] as const) {
    if (value >= factor && value % factor === 0) return `${value / factor}${unit}`
  }
  return null
}

/**
 * Instance settings.
 *
 * The form is built FROM the server's registry, not from a list in this file: a setting
 * added to `instance-settings.ts` appears here with its label, group, description, bounds
 * and default, with nothing to remember to update. That is the point of the registry - a
 * hardcoded form here would be the same "value decided in code" problem in a new place.
 *
 * A field that is showing its default says so. Without that, an operator cannot tell a
 * value they chose from one they inherited, which is the difference between "this is how
 * our gateway is configured" and "this is what the software does out of the box".
 *
 * The tabs come from the same registry, for the same reason: the groups are the server's
 * groups, so a setting added to a new group cannot end up in a tab that does not exist.
 * Routing is pinned first because it is the one group that changes how requests are
 * served for everyone; the rest are alphabetical.
 *
 * One card per setting rather than one card per page, because the groups hold unrelated
 * values: reading the audit retention should not mean scrolling past the OIDC timeouts.
 *
 * The save bar is sticky because a pending edit can sit in a tab you are not looking at,
 * and an edit that is saved without you noticing is worse than one that is rejected.
 */
export default function Settings() {
  const qc = useQueryClient()
  const { data: me } = useMe()
  const [params, setParams] = useSearchParams()
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [tabsCollapsed, setTabsCollapsed] = useState(false)
  const [tabRowOf, setTabRowOf] = useState<Record<string, number>>({})
  const [tabRowCount, setTabRowCount] = useState(1)
  const tabListRef = useRef<HTMLDivElement>(null)

  const { data, isLoading, isError } = useQuery({
    queryKey: ["instance-settings"],
    queryFn: () => api.get("/settings/instance").then((r) => r.data.data.settings as SettingRow[]),
  })

  const rows = data ?? []
  const groups = useMemo(() => {
    const map = new Map<string, SettingRow[]>()
    for (const row of rows) {
      const key = row.group || "General"
      map.set(key, [...(map.get(key) ?? []), row])
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [rows])

  /*
   * Routing first, then alphabetical. Sorting the whole list was the old behaviour and
   * put the group that decides how every request is routed somewhere in the middle.
   */
  /*
   * Legal is the only tab an operator without `settings.manage` never sees. The others are
   * read-only for that role (the fields are disabled), but a legal editor has no read-only
   * mode worth showing: its whole content is a list of documents and their text, and a
   * textarea that refuses to accept a keystroke reads as a broken page rather than as a
   * permission.
   */
  const canManage = hasPermission(me?.permissions ?? [], "settings.manage")

  const tabs = useMemo(() => {
    const names = groups.map(([name]) => name)
    const rest = names.filter((name) => name !== "Routing").sort((a, b) => a.localeCompare(b))
    /*
     * Budgets is pinned last and does not come from the registry: a spend cap is a
     * row in the budget tables, not a key/value setting, so it has no group to be
     * listed under. It lives on this page because a cap is a setting; the Dashboard
     * is for what the gateway did, not for what it is allowed to do.
     */
    return [
      ALL_TAB,
      ...(names.includes("Routing") ? ["Routing", ...rest] : rest),
      ...(canManage ? [LEGAL_TAB] : []),
      BUDGETS_TAB,
    ]
  }, [groups, canManage])

  /*
   * The open tab lives in the URL so a refresh keeps it. A `?tab=` naming a group that no
   * longer exists falls back to the first tab instead of rendering an empty page.
   */
  const requested = params.get("tab")
  const activeTab = requested && tabs.includes(requested) ? requested : tabs[0] ?? ""

  const selectTab = (value: string) => {
    const next = new URLSearchParams(params)
    next.set("tab", value)
    setParams(next, { replace: true })
  }

  const measureTabRows = () => {
    const list = tabListRef.current
    if (!list) return
    const elements = Array.from(list.querySelectorAll<HTMLElement>("[data-setting-tab]"))
    const next: Record<string, number> = {}
    let lastTop = Number.NaN
    let row = -1
    for (const el of elements) {
      const name = el.dataset.settingTab
      if (!name) continue
      const top = Math.round(el.getBoundingClientRect().top)
      if (Number.isNaN(lastTop) || Math.abs(top - lastTop) > 2) {
        row += 1
        lastTop = top
      }
      next[name] = row
    }
    if (row >= 0) {
      setTabRowOf((previous) => {
        const names = Object.keys(next)
        if (
          names.length === Object.keys(previous).length &&
          names.every((name) => previous[name] === next[name])
        ) {
          return previous
        }
        return next
      })
      setTabRowCount((previous) => (previous === row + 1 ? previous : row + 1))
    }
  }

  useLayoutEffect(() => {
    if (!tabsCollapsed) measureTabRows()
  }, [tabs, tabsCollapsed, rows.length])

  useEffect(() => {
    const list = tabListRef.current
    if (!list || tabsCollapsed) return
    const observer = new ResizeObserver(() => measureTabRows())
    observer.observe(list)
    return () => observer.disconnect()
  }, [tabs, tabsCollapsed])

  const save = useMutation({
    mutationFn: (patch: Record<string, string>) => api.patch("/settings/instance", patch).then((r) => r.data),
    onSuccess: () => {
      toast.success("Settings saved")
      setDraft({})
      setErrors({})
      qc.invalidateQueries({ queryKey: ["instance-settings"] })
    },
    onError: (err: any) => {
      /*
       * Field-level messages are shown verbatim, beside the field they are about. The API
       * rejects an out-of-range value with the bound it missed, and "Must be at most ..."
       * under that input is the whole reason a settings form beats editing a table by hand.
       */
      const fields = err.response?.data?.error?.fields as Record<string, string> | undefined
      setErrors(fields ?? {})
      const first = fields ? Object.entries(fields)[0] : null
      toast.error(first ? `${first[0]}: ${first[1]}` : err.response?.data?.error?.message ?? err.message)
    },
  })

  const reset = useMutation({
    mutationFn: (key: string) => api.delete(`/settings/instance/${key}`).then((r) => r.data),
    onSuccess: (_result, key) => {
      toast.success("Returned to the default")
      setDraft((current) => {
        const next = { ...current }
        delete next[key]
        return next
      })
      setErrors((current) => {
        const next = { ...current }
        delete next[key]
        return next
      })
      qc.invalidateQueries({ queryKey: ["instance-settings"] })
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const dirtyKeys = Object.keys(draft)
  const dirtyGroups = useMemo(() => {
    const found = new Set<string>()
    for (const row of rows) {
      if (row.key in draft) found.add(row.group || "General")
    }
    return [...found].sort((a, b) => a.localeCompare(b))
  }, [rows, draft])

  /*
   * What the input shows for a row with no pending edit. A duration is shown in the unit it
   * is read in, so a stored 120000 reads as "2m"; a value no single unit divides exactly stays
   * the bare number, so what is shown is always the value that is stored.
   */
  const storedText = (row: SettingRow) => {
    if (row.type === "duration" && typeof row.value === "number") {
      const shown = showMs(row.value)
      if (shown) return shown
    }
    return String(row.value)
  }

  const boundText = (row: SettingRow) => {
    if (row.min === null && row.max === null) return null
    /*
     * Bounds are stored in milliseconds and shown in the largest unit that divides them
     * exactly, so a reader sees "1h to 720h" and not "3600000 to 2592000000".
     */
    const show = (value: number) => (row.type === "duration" ? (showMs(value) ?? `${value}ms`) : String(value))
    if (row.min !== null && row.max !== null) return `${show(row.min)} to ${show(row.max)}`
    if (row.min !== null) return `at least ${show(row.min)}`
    return `at most ${show(row.max!)}`
  }

  const renderSettingsCard = (items: SettingRow[]) => (
    <Card className="py-0">
      <CardContent className="divide-y p-0">
        {items.map((row) => {
          const value = draft[row.key] ?? storedText(row)
          const error = errors[row.key]
          const bounds = boundText(row)
          const inputId = `setting-${row.key}`
          return (
            <div
              key={row.key}
              className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_16rem] sm:items-center sm:gap-4 sm:p-4"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <label htmlFor={inputId} className="text-sm font-medium" title={row.description}>
                    {row.label}
                  </label>
                  {row.source === "default" ? (
                    <span className="text-[11px] text-muted-foreground">default</span>
                  ) : null}
                </div>
                {bounds ? <p className="text-[11px] text-muted-foreground">{bounds}</p> : null}
                {error ? <p className="text-xs text-destructive">{error}</p> : null}
              </div>
              <div className="flex w-full items-center gap-1.5">
                {row.type === "choice" && row.options ? (
                  <Select
                    items={row.options}
                    value={value}
                    disabled={!canManage}
                    onValueChange={(next) => {
                      if (!next) return
                      setDraft((current) => {
                        const copy = { ...current }
                        if (next === storedText(row)) delete copy[row.key]
                        else copy[row.key] = next
                        return copy
                      })
                    }}
                  >
                    <SelectTrigger
                      id={inputId}
                      aria-label={row.label}
                      className="h-9 min-w-0 flex-1 text-sm sm:h-8"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {row.options.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id={inputId}
                    value={value}
                    aria-label={row.label}
                    aria-invalid={error ? true : undefined}
                    disabled={!canManage}
                    onChange={(e) =>
                      setDraft((current) => {
                        const next = { ...current }
                        if (e.target.value === storedText(row)) delete next[row.key]
                        else next[row.key] = e.target.value
                        return next
                      })
                    }
                    className="h-9 min-w-0 flex-1 text-sm sm:h-8"
                  />
                )}
                {row.source === "database" ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    title="Return to the default"
                    aria-label={`Return ${row.label} to the default`}
                    onClick={() => reset.mutate(row.key)}
                    disabled={!canManage || reset.isPending}
                  >
                    <RotateCcw size={14} />
                  </Button>
                ) : null}
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )

  const renderTabSection = (name: string) => {
    const items = groups.find(([group]) => group === name)?.[1] ?? []
    return (
      <Section key={name} className="space-y-4">
        <SectionHeader title={name} />
        {name === "Routing" ? <RoutingCard /> : null}
        {name === LEGAL_TAB ? <LegalSection canManage={canManage} /> : null}
        {name === BUDGETS_TAB ? <BudgetsSection /> : null}
        {items.length > 0 ? renderSettingsCard(items) : null}
      </Section>
    )
  }

  return (
    <div className="space-y-6">
      {isLoading ? (
        <SettingsSkeleton />
      ) : isError ? (
        <p className="text-sm text-destructive">Could not load settings.</p>
      ) : (
        <>
          <Tabs value={activeTab} onValueChange={selectTab} className="gap-4">
            <div className="flex items-start gap-2">
              <div
                className="min-w-0 flex-1 overflow-hidden rounded-lg transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] [contain:layout_paint] [will-change:height]"
                style={{
                  height:
                    tabsCollapsed && tabRowCount > 1
                      ? 32
                      : tabRowCount * 32 + Math.max(0, tabRowCount - 1) * 4,
                }}
              >
                <div ref={tabListRef} className="min-w-0">
                  <TabsList
                    className="group-data-horizontal/tabs:h-auto grid h-auto w-full auto-rows-[2rem] grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-1 px-[3px] py-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] [will-change:transform]"
                    style={{
                      transform:
                        tabsCollapsed && tabRowCount > 1 && tabRowOf[activeTab]
                          ? `translateY(-${tabRowOf[activeTab] * 36}px)`
                          : undefined,
                    }}
                  >
                    {tabs.map((name) => {
                      const activeRow = tabRowOf[activeTab]
                      const inactive =
                        tabsCollapsed &&
                        tabRowCount > 1 &&
                        activeRow !== undefined &&
                        tabRowOf[name] !== activeRow
                      return (
                        <TabsTrigger
                          key={name}
                          value={name}
                          data-setting-tab={name}
                          aria-hidden={inactive || undefined}
                          tabIndex={inactive ? -1 : undefined}
                          className={cn(
                            "h-[25px] w-full min-w-0 self-center justify-center px-2 text-xs transition-colors duration-150 sm:px-3 sm:text-sm",
                            inactive && "pointer-events-none",
                          )}
                        >
                          <span className="truncate">{name}</span>
                          {dirtyGroups.includes(name) ||
                          (name === ALL_TAB && dirtyKeys.length > 0) ? (
                            <span
                              aria-hidden
                              className="size-1.5 shrink-0 rounded-full bg-primary"
                            />
                          ) : null}
                        </TabsTrigger>
                      )
                    })}
                  </TabsList>
                </div>
              </div>
              {tabRowCount > 1 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={tabsCollapsed ? "Expand setting tabs" : "Collapse setting tabs"}
                  title={tabsCollapsed ? "Show all tabs" : "Collapse tabs"}
                  onClick={() => setTabsCollapsed((value) => !value)}
                >
                  {tabsCollapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
                </Button>
              ) : null}
            </div>

            {tabs.map((name) => (
              <TabsContent key={name} value={name} className="space-y-6">
                {name === ALL_TAB
                  ? tabs.filter((tab) => tab !== ALL_TAB).map((tab) => renderTabSection(tab))
                  : renderTabSection(name)}
              </TabsContent>
            ))}
          </Tabs>

          {dirtyKeys.length > 0 ? (
            <div className="pointer-events-none sticky bottom-2 z-10 flex justify-center px-1">
              <div className="pointer-events-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-2 rounded-2xl border bg-card/95 px-3 py-2 shadow-lg backdrop-blur sm:w-auto sm:flex-nowrap sm:rounded-full sm:py-1.5 sm:ps-4 sm:pe-1.5">
                <span className="min-w-0 text-xs text-muted-foreground">
                  {dirtyKeys.length} unsaved change{dirtyKeys.length === 1 ? "" : "s"} in{" "}
                  {dirtyGroups.join(", ")}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="sm"
                    className="h-8 rounded-full px-3"
                    onClick={() => save.mutate(draft)}
                    disabled={save.isPending}
                  >
                    Save
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 rounded-full px-3"
                    onClick={() => {
                      setDraft({})
                      setErrors({})
                    }}
                  >
                    Discard
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}



