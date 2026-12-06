import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Minus, Plus } from "lucide-react"
import { hasPermission } from "@waypoint/types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { useMe } from "@/hooks/useApi"
import { cn } from "@/lib/utils"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

interface StrategyInfo {
  value: string
  label: string
  description: string
}

interface RoutingPayload {
  strategy: string
  maxRetries: number
  strategies: StrategyInfo[]
  accounts: { id: string; provider: string; nickname: string | null; priority: number }[]
}

/**
 * How the capable-account pool is turned into an order.
 *
 * This is the setting that decides which provider pays for a request, so the two
 * things it must make obvious are: what each strategy actually does, and what
 * `priority` will do with the numbers currently on the accounts. A strategy
 * selector whose effect is invisible is the same class of problem as a switch with
 * no reader.
 *
 * Three panels rather than one block, because they answer different questions: the
 * decision (which order), the tolerance (how patient one account is), and the
 * consequence (what the numbers on the accounts currently do). Stacked in a single
 * column they read as one long form field, and the account list is the long one, so
 * the retry control ended up below the fold.
 *
 * Every strategy keeps its description visible rather than only the selected one,
 * because reading what an option does must not require committing to it first.
 *
 * No heading of its own: the panel that hosts this supplies the title and the
 * sentence about capable models already being filtered out.
 */
export function RoutingCard() {
  const qc = useQueryClient()
  const { data: me } = useMe()
  const { data, isLoading, isError } = useQuery({
    queryKey: ["routing"],
    queryFn: () => api.get("/system/routing").then((r) => r.data.data as RoutingPayload),
  })
  const [saving, setSaving] = useState(false)

  // The API enforces this too; here it only decides whether the controls render as
  // usable, since a control that 403s on use is worse than one that is not offered.
  const canManage = hasPermission(me?.permissions ?? [], "settings.manage")

  const save = async (strategy: string, maxRetries: number) => {
    setSaving(true)
    try {
      await api.put("/system/routing", { strategy, maxRetries })
      toast.success("Routing settings saved")
      qc.invalidateQueries({ queryKey: ["routing"] })
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setSaving(false)
    }
  }

  if (isError) {
    return (
      <Card>
        <CardContent className="text-sm text-destructive">
          Could not load routing settings. This page needs permission to view usage.
        </CardContent>
      </Card>
    )
  }

  if (isLoading || !data) {
    return (
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Skeleton className="h-96 w-full" />
        <div className="space-y-4">
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-56 w-full" />
        </div>
      </div>
    )
  }

  const usesPriority = data.strategy === "priority"
  const busy = saving || !canManage

  // Grouped by level, because equal numbers sharing a turn is the behaviour a flat
  // list of rows cannot show: two rows with the same number look like a mistake.
  const levels = (() => {
    const map = new Map<number, RoutingPayload["accounts"]>()
    for (const a of data.accounts) {
      const list = map.get(a.priority)
      if (list) list.push(a)
      else map.set(a.priority, [a])
    }
    return [...map.entries()].sort((x, y) => x[0] - y[0])
  })()

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="text-base">Strategy</CardTitle>
          <CardDescription>
            The order the capable accounts are tried in. A change applies to the next request.
          </CardDescription>
          {saving ? (
            <CardAction>
              <Spinner className="size-4 text-muted-foreground" />
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-4">
          <div role="radiogroup" aria-label="Routing strategy" className="space-y-2">
            {data.strategies.map((s) => {
              const selected = s.value === data.strategy
              return (
                <button
                  key={s.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy}
                  onClick={() => {
                    if (!selected) void save(s.value, data.maxRetries)
                  }}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg border p-3 text-start transition-colors",
                    selected ? "border-primary/60 bg-primary/5" : "hover:bg-muted/40",
                    !canManage && "cursor-not-allowed opacity-70",
                    saving && "opacity-70",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/40",
                    )}
                  >
                    {selected ? <Check size={10} strokeWidth={3} /> : null}
                  </span>
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{s.label}</span>
                      {selected ? (
                        <Badge variant="secondary" className="text-[10px] font-normal">
                          in use
                        </Badge>
                      ) : null}
                    </span>
                    <span className="block text-xs leading-relaxed text-muted-foreground">
                      {s.description}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>

          {!canManage ? (
            <p className="text-xs text-muted-foreground">
              Read only. Changing routing needs the settings.manage permission.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <div className="space-y-4">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Retries per account</CardTitle>
            <CardDescription>
              How many times one account is retried after a transient error before the next one is
              tried. It does not limit how many accounts are tried: that is the whole capable pool.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-3">
              <div className="flex items-center rounded-lg border">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-e-none"
                  aria-label="One retry fewer"
                  disabled={busy || data.maxRetries <= 0}
                  onClick={() => void save(data.strategy, data.maxRetries - 1)}
                >
                  <Minus size={14} />
                </Button>
                <span className="w-9 text-center text-sm font-medium tabular-nums">
                  {data.maxRetries}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-s-none"
                  aria-label="One retry more"
                  disabled={busy || data.maxRetries >= 5}
                  onClick={() => void save(data.strategy, data.maxRetries + 1)}
                >
                  <Plus size={14} />
                </Button>
              </div>
              <span className="text-xs text-muted-foreground">0 to 5</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center justify-between gap-3 text-base">
              <span className="whitespace-nowrap">Account priority</span>
              <Badge variant={usesPriority ? "default" : "secondary"} className="font-normal">
                {usesPriority ? "in use" : "not in use"}
              </Badge>
            </CardTitle>
            <CardDescription>
              {usesPriority
                ? "Lower numbers are tried first."
                : "The selected strategy decides the order, so these numbers are ignored."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.accounts.length === 0 ? (
              <Empty className="w-full border p-4">
                <EmptyHeader>
                  <EmptyTitle>No active accounts</EmptyTitle>
                  <EmptyDescription>
                    Accounts appear here once a provider is connected.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div
                className={cn(
                  "space-y-3 pe-1",
                  data.accounts.length > 5 && "max-h-64 overflow-y-auto",
                  !usesPriority && "opacity-60",
                )}
              >
                {levels.map(([priority, accounts]) => (
                  <div key={priority} className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                        Priority {priority}
                      </span>
                      {accounts.length > 1 ? (
                        <span className="text-[11px] text-muted-foreground">tried in turn</span>
                      ) : null}
                    </div>
                    {accounts.map((a) => (
                      <div
                        key={a.id}
                        className="flex items-center justify-between gap-3 rounded-md border px-2.5 py-1.5 text-sm"
                      >
                        <span className="truncate">{a.nickname ?? a.provider}</span>
                        {a.nickname ? (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {a.provider}
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">
              A number is set on the account itself. An account that was never given one counts as
              0, and accounts sharing a number are used in turn.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

