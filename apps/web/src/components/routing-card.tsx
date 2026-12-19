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
 * Two panels: the decision (which order) and the tolerance (how patient one
 * account is). Per-account priority still works in the background; its list is
 * not shown here.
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
        <div className="space-y-3 rounded-xl border bg-card p-4">
          <Skeleton className="h-4 w-32" />
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="flex items-center gap-3 border-t pt-3">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-1/3 max-w-40" />
                <Skeleton className="h-2.5 w-1/2 max-w-56" />
              </div>
              <Skeleton className="h-5 w-14 shrink-0 rounded-full" />
            </div>
          ))}
        </div>
        <div className="space-y-4">
          {[0, 1].map((index) => (
            <div key={index} className="space-y-3 rounded-xl border bg-card p-4">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-2.5 w-2/3" />
              <Skeleton className="h-8 w-28" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  const busy = saving || !canManage

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="text-base">Strategy</CardTitle>
          <CardDescription>Order capable accounts are tried in.</CardDescription>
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
            <CardDescription>Retries per account before trying the next one.</CardDescription>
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
      </div>
    </div>
  )
}

