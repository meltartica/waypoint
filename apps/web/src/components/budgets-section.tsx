import { useState } from "react"
import { AlertTriangle, Pencil } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  useBudgets,
  useMe,
  useUpdateInstanceBudget,
  useUpdateMyBudget,
  type BudgetStatus,
} from "@/hooks/useApi"
import { toast } from "@/lib/notify"

/*
 * Base UI's Select wants the options twice: as `items`, so the closed trigger can
 * print the label of the value it holds, and as the rendered rows. One list per
 * control keeps the two from drifting.
 */
const PERIOD_ITEMS = [
  { value: "day", label: "Day (calendar, server time)" },
  { value: "month", label: "Month (calendar, server time)" },
  { value: "total", label: "Total (no reset)" },
]

const ACTION_ITEMS = [
  { value: "block", label: "Refuse requests" },
  { value: "warn", label: "Only report" },
]

const WINDOW_ITEMS = [
  { value: "1s", label: "1 second" },
  { value: "1m", label: "1 minute" },
  { value: "1h", label: "1 hour" },
  { value: "1d", label: "1 day" },
]

/**
 * Spend caps: what is in force, what has been spent against it, and where to set
 * it.
 *
 * Two things this deliberately states rather than hides:
 *
 *  - **The check is not to the cent.** Enforcement reads a cached total, so a cap
 *    can overshoot by the window shown here. A page that presented the number as
 *    exact would be describing something the gateway does not do.
 *  - **`warn` does not stop anything.** The two actions are labelled with what
 *    they do, because "warn" reading as a cap that blocks would be the same class
 *    of mistake as the decorative switches this page's siblings used to carry.
 */
export function BudgetsSection() {
  const { data: me } = useMe()
  const { data, isLoading, isError } = useBudgets()
  const [editing, setEditing] = useState<null | "instance" | "user">(null)

  // `settings.manage` guards the instance cap; the API enforces it too, so this
  // only decides whether the control is rendered at all.
  const canManageInstance = (me?.permissions ?? []).includes("settings.manage")

  const rows: BudgetStatus[] = [...(data?.statuses ?? []), ...(data?.keys ?? [])]
  const overshoot = data?.cacheTtlMs ?? 10000

  // No heading of its own: the host renders one, the way the Routing tab labels
  // the routing card. A component that repeated its tab's name would print it twice.
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Spend caps in force</CardTitle>
          <CardDescription>
            A cap is checked before every request. The spend figure is cached for{" "}
            {Math.round(overshoot / 1000)}s, so a cap can overshoot by that much traffic and never
            undershoots.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isError ? (
            <p className="text-sm text-destructive">Could not load budgets.</p>
          ) : isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              None. Nothing bounds spending right now. Set an instance cap below, a per-key cap on a
              key, or a cap on your own account.
            </p>
          ) : (
            <div className="space-y-3">
              {rows.map((b) => (
                <BudgetRow key={`${b.scope}:${b.id ?? "instance"}`} budget={b} />
              ))}
            </div>
          )}

          <div className="flex flex-wrap gap-2 border-t pt-4">
            <Button variant="outline" size="sm" onClick={() => setEditing(editing === "user" ? null : "user")}>
              <Pencil size={14} className="mr-1" />
              {editing === "user" ? "Close" : "My account cap"}
            </Button>
            {canManageInstance ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setEditing(editing === "instance" ? null : "instance")}
              >
                <Pencil size={14} className="mr-1" />
                {editing === "instance" ? "Close" : "Instance cap"}
              </Button>
            ) : null}
          </div>

          {editing ? (
            <BudgetEditor
              scope={editing}
              current={
                editing === "instance"
                  ? data?.statuses.find((s) => s.scope === "instance") ?? null
                  : data?.statuses.find((s) => s.scope === "user") ?? null
              }
            />
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

/**
 * Mirror of the API's `usdPair`.
 *
 * Kept in step with `services/budgets.ts` on purpose: the card and the refusal
 * message describe the same cap, and two formatters would eventually disagree
 * about what the same cap says. Decimals come from the smaller figure, so a small
 * cap cannot render as `$0.000000` next to a real spend.
 */
function usdPair(limit: number, spent: number): { limit: string; spent: string } {
  const smallest = [limit, spent].filter((v) => v > 0).reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY)
  const decimals =
    !Number.isFinite(smallest) || smallest >= 1
      ? 2
      : smallest >= 0.01
        ? 4
        : Math.min(8, Math.max(4, Math.ceil(-Math.log10(smallest)) + 2))
  return { limit: `$${limit.toFixed(decimals)}`, spent: `$${spent.toFixed(decimals)}` }
}

function BudgetRow({ budget }: { budget: BudgetStatus }) {
  // Clamped only for the BAR. The percentage next to it shows the real figure, so
  // a scope at 300% is not drawn as though it were exactly full.
  const barPercent = Math.min(100, Math.max(0, budget.fraction * 100))
  const over = budget.fraction > 1
  const money = usdPair(budget.limitUsd, budget.spentUsd)

  return (
    <div className="rounded-md border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{budget.label ?? budget.scope}</span>
          <Badge variant="outline">{budget.scope}</Badge>
          <Badge variant={budget.action === "block" ? "destructive" : "secondary"}>
            {budget.action === "block" ? "blocks" : "warns only"}
          </Badge>
          {budget.exceeded ? (
            <span className="flex items-center gap-1 text-xs text-destructive">
              <AlertTriangle size={12} /> over budget
            </span>
          ) : null}
        </div>
        <span className="text-sm tabular-nums">
          {money.spent} / {money.limit}{" "}
          <span className={over ? "text-destructive" : "text-muted-foreground"}>
            ({(budget.fraction * 100).toFixed(1)}%)
          </span>
        </span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full ${over ? "bg-destructive" : "bg-primary"}`}
          style={{ width: `${barPercent}%` }}
        />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Per {budget.period === "total" ? "lifetime" : budget.period}
        {budget.resetsAt ? `, resets ${new Date(budget.resetsAt).toLocaleDateString()}` : ", no reset"}
      </p>
    </div>
  )
}

/**
 * Set or clear one cap.
 *
 * Clearing is a first-class action rather than "type 0": the parser rejects a zero
 * limit precisely because "no cap" and "spend nothing" must not share a value, and
 * a form that could only express one of them would push people toward the wrong
 * one.
 */
function BudgetEditor({ scope, current }: { scope: "instance" | "user"; current: BudgetStatus | null }) {
  const [limit, setLimit] = useState(current ? String(current.limitUsd) : "")
  const [period, setPeriod] = useState<"day" | "month" | "total">(current?.period ?? "month")
  const [action, setAction] = useState<"warn" | "block">(current?.action ?? "block")
  // The request limit lives on the same person as the spend cap, so it is edited
  // here rather than on another page: two limits on one account are one decision.
  const [reqLimit, setReqLimit] = useState("")
  const [reqWindow, setReqWindow] = useState("1m")

  const instance = useUpdateInstanceBudget()
  const mine = useUpdateMyBudget()
  // Only used to drive the pending state and the Clear button's disabled prop;
  // the mutations are called directly because the two scopes take different
  // bodies (see `clear`).
  const mutation = scope === "instance" ? instance : mine

  const save = async () => {
    if (scope === "instance") {
      const parsed = Number(limit)
      if (!Number.isFinite(parsed) || parsed <= 0) {
        toast.error("Enter a limit greater than 0, or use Clear to remove the cap.")
        return
      }
      try {
        await instance.mutateAsync({ limitUsd: parsed, period, action })
        toast.success("Instance cap saved")
      } catch (err: any) {
        toast.error(err.response?.data?.error?.message ?? err.message)
      }
      return
    }

    // Both fields go together, because the route treats an omitted field as
    // "unchanged" and a user editing the request limit must not clear their cap.
    const parsed = Number(limit)
    const body: { budget?: unknown; rateLimits?: unknown } = {}
    if (limit === "") body.budget = null
    else if (Number.isFinite(parsed) && parsed > 0) body.budget = { limitUsd: parsed, period, action }
    else {
      toast.error("Enter a limit greater than 0, or leave it empty to remove the cap.")
      return
    }
    const reqs = Number(reqLimit)
    if (reqLimit === "") body.rateLimits = null
    else if (Number.isInteger(reqs) && reqs > 0) body.rateLimits = { requests: reqs, window: reqWindow }
    else {
      toast.error("Enter a whole number of requests, or leave it empty for no limit.")
      return
    }

    try {
      await mine.mutateAsync(body)
      toast.success("Your limits were saved")
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }

  const clear = async () => {
    try {
      // The two scopes take different bodies: the instance cap is the budget
      // itself, while the personal one is a pair so clearing cannot wipe the
      // request limit by omission.
      if (scope === "instance") await instance.mutateAsync(null)
      else await mine.mutateAsync({ budget: null, rateLimits: null })
      setLimit("")
      setReqLimit("")
      toast.success("Limits removed")
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }

  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="grid gap-3 @md/section:grid-cols-3">
        <div className="space-y-2">
          <Label htmlFor={`budget-limit-${scope}`}>Spend limit (USD)</Label>
          <Input
            id={`budget-limit-${scope}`}
            inputMode="decimal"
            placeholder="20.00"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`budget-period-${scope}`}>Period</Label>
          <Select
            items={PERIOD_ITEMS}
            value={period}
            onValueChange={(value) => setPeriod((value ?? "month") as typeof period)}
          >
            <SelectTrigger id={`budget-period-${scope}`} className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PERIOD_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`budget-action-${scope}`}>When exceeded</Label>
          <Select
            items={ACTION_ITEMS}
            value={action}
            onValueChange={(value) => setAction((value ?? "block") as typeof action)}
          >
            <SelectTrigger id={`budget-action-${scope}`} className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ACTION_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {scope === "user" ? (
        <div className="grid gap-3 @md/section:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="budget-req-limit">Request limit</Label>
            <Input
              id="budget-req-limit"
              type="number"
              min={1}
              placeholder="none"
              value={reqLimit}
              onChange={(e) => setReqLimit(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="budget-req-window">Per</Label>
            <Select
              items={WINDOW_ITEMS}
              value={reqWindow}
              onValueChange={(value) => setReqWindow(value ?? "1m")}
            >
              <SelectTrigger id="budget-req-window" className="h-9 w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WINDOW_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="self-end pb-2 text-xs text-muted-foreground">
            Applies to every key you hold, so a new key does not reset it.
          </p>
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button size="sm" onClick={save} disabled={mutation.isPending}>
          {mutation.isPending ? "Saving..." : "Save limits"}
        </Button>
        <Button variant="ghost" size="sm" onClick={clear} disabled={mutation.isPending || !current}>
          Clear
        </Button>
      </div>
    </div>
  )
}

