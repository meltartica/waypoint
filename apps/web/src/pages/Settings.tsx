import { useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useSearchParams } from "react-router-dom"
import { hasPermission } from "@waypoint/types"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BudgetsSection } from "@/components/budgets-section"
import { LegalSection } from "@/components/legal-section"
import { RoutingCard } from "@/components/routing-card"
import { RotateCcw } from "lucide-react"
import { toast } from "@/lib/notify"
import { useMe } from "@/hooks/useApi"
import api from "@/lib/api"

/* The one tab that does not come from the settings registry; see the `tabs` memo. */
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

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">Instance settings</h2>
        <p className="text-sm text-muted-foreground">
          Operational values stored in the database and applied without a redeploy. A setting
          showing its default has no stored row; saving writes one, and Reset removes it.
          {canManage ? "" : " Your account can read these but not change them."}
        </p>
      </div>

      {isLoading ? (
        <div className="space-y-3">
          <Skeleton className="h-9 w-80" />
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : isError ? (
        <p className="text-sm text-destructive">Could not load settings.</p>
      ) : (
        <>
          <Tabs value={activeTab} onValueChange={selectTab} className="gap-4">
            <TabsList className="h-auto flex-wrap justify-start gap-1 p-1 group-data-horizontal/tabs:h-auto">
              {tabs.map((name) => (
                <TabsTrigger key={name} value={name} className="h-7 flex-none px-3">
                  {name}
                  {dirtyGroups.includes(name) ? (
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-primary"
                    />
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>

            {tabs.map((name) => {
              const items = groups.find(([group]) => group === name)?.[1] ?? []
              return (
                <TabsContent key={name} value={name} className="space-y-4">
                  {name === "Routing" ? (
                    <div className="space-y-4">
                      <div className="space-y-1">
                        <h3 className="text-sm font-medium">Routing</h3>
                        <p className="text-xs text-muted-foreground">
                          Which account pays for a request. Providers that cannot serve the
                          requested model are already excluded before this ordering applies.
                        </p>
                      </div>
                      <RoutingCard />
                    </div>
                  ) : null}

                  {name === LEGAL_TAB ? <LegalSection canManage={canManage} /> : null}

                  {name === BUDGETS_TAB ? (
                    <div className="space-y-4">
                      <div className="space-y-1">
                        <h3 className="text-sm font-medium">Budgets</h3>
                        <p className="text-xs text-muted-foreground">
                          Every spend cap in force, on the instance, on your own account and on
                          individual keys. The instance and account caps are set here; a key cap is
                          set on the key itself.
                        </p>
                      </div>
                      <BudgetsSection />
                    </div>
                  ) : null}

                  {items.map((row) => {
                    const value = draft[row.key] ?? storedText(row)
                    const error = errors[row.key]
                    return (
                      <Card key={row.key}>
                        <CardHeader className="pb-3">
                          <CardTitle className="flex flex-wrap items-center gap-2 text-sm font-medium">
                            {row.label}
                            {row.source === "default" ? (
                              <Badge variant="secondary" className="text-[10px] font-normal">
                                default
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="text-[10px] font-normal">
                                stored
                              </Badge>
                            )}
                          </CardTitle>
                          <CardDescription>{row.description}</CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-2">
                          <div className="flex items-center gap-2">
                            {row.type === "choice" && row.options ? (
                              /*
                               * A list rather than a text box, because the server accepts only the
                               * declared values: a typo in a free-text field is rejected on save
                               * with "Expected one of ...", which is a worse way to learn the
                               * options than being shown them.
                               *
                               * `items` has to be passed to the root or the closed trigger prints
                               * the raw stored value (`cap-remote` instead of "Cap, another
                               * origin").
                               */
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
                                <SelectTrigger aria-label={row.label} className="h-8 max-w-64 text-sm">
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
                                className="h-8 max-w-64 text-sm"
                              />
                            )}                            {row.source === "database" ? (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8 shrink-0"
                                title="Return to the default"
                                onClick={() => reset.mutate(row.key)}
                                disabled={!canManage || reset.isPending}
                              >
                                <RotateCcw size={14} />
                              </Button>
                            ) : null}
                          </div>
                          {error ? <p className="text-xs text-destructive">{error}</p> : null}
                          <p className="text-[11px] text-muted-foreground">
                            {boundText(row) ? `${boundText(row)} · ` : ""}
                            {row.type === "duration" ? "accepts 30s, 15m, 24h, 7d · " : ""}
                            <span className="font-mono">{row.key}</span>
                          </p>
                        </CardContent>
                      </Card>
                    )
                  })}
                </TabsContent>
              )
            })}
          </Tabs>

          {dirtyKeys.length > 0 ? (
            <div className="pointer-events-none sticky bottom-2 z-10 flex justify-center">
              <div className="pointer-events-auto flex items-center gap-2 rounded-full border bg-card/95 py-1.5 ps-4 pe-1.5 shadow-lg backdrop-blur">
                <span className="text-xs text-muted-foreground">
                  {dirtyKeys.length} unsaved change{dirtyKeys.length === 1 ? "" : "s"} in{" "}
                  {dirtyGroups.join(", ")}
                </span>
                <Button
                  size="sm"
                  className="rounded-full"
                  onClick={() => save.mutate(draft)}
                  disabled={save.isPending}
                >
                  Save
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="rounded-full"
                  onClick={() => {
                    setDraft({})
                    setErrors({})
                  }}
                >
                  Discard
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}



