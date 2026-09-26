import * as React from "react"
import { Link } from "react-router-dom"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import {
  useQuota,
  type AccountQuota,
  type ProviderUsage,
  type QuotaWindow,
} from "@/hooks/useApi"
import { providerLabels, providerLogos, toUrlName } from "@/pages/Providers"
import { AlertCircle, ChevronRightIcon, Copy, KeyRoundIcon, RefreshCw } from "lucide-react"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { toast } from "sonner"

/**
 * Providers whose meter this gateway can actually read.
 *
 * `opencode_zen` is deliberately absent: Zen is pay-as-you-go credit with no
 * usage API, so it is answered by the usage table instead of a card that could
 * only ever say "unavailable".
 */
const SUPPORTED = ["github_copilot", "codex", "opencode_go"]

/**
 * The provider's display name, falling back to its id.
 *
 * `providerLabels` is keyed by the **URL slug** (`opencode-zen`), not the
 * provider id (`opencode_zen`), so the id has to be converted first. Single-word
 * ids like `groq` and `mistral` render either way, which is exactly why this
 * looked right until a multi-word one showed up raw.
 */
function providerLabel(provider: string): string {
  return providerLabels[toUrlName(provider)] ?? provider
}

/**
 * Reset timing, split the way the console shows it: a coarse "in 5d 5h" for the
 * scannable row, with the exact timestamp on the title attribute. Returns null
 * when the provider reports no reset, so the caller can omit the line entirely
 * rather than print "—" where a countdown belongs.
 */
function resetLabel(resetAt: string | null): string | null {
  if (!resetAt) return null
  const ms = Date.parse(resetAt)
  if (!Number.isFinite(ms)) return null

  const remaining = ms - Date.now()
  if (remaining <= 0) return "Resets now"

  const minutes = Math.floor(remaining / 60_000)
  if (minutes < 60) return `Resets in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `Resets in ${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return `Resets in ${days}d ${hours % 24}h`
}

function resetTitle(resetAt: string | null): string | undefined {
  if (!resetAt) return undefined
  const ms = Date.parse(resetAt)
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : undefined
}

/**
 * The whole row is the bar, so there is no separate figure to read: the
 * percentage sits next to the label and the track is split into a used segment
 * and a remainder across a 1-unit gap. `flexGrow` carries the proportions, so
 * the two segments stay correct at any width without a fixed-pixel fill.
 */
function UsageBar({ usedPercent }: { usedPercent: number }) {
  const used = Math.max(0, Math.min(100, usedPercent))
  const remaining = 100 - used
  // Colour is the state, matching the console: green while there is room, amber
  // when a window is close, red once it is spent.
  const fill = used >= 90 ? "bg-red-500" : used >= 75 ? "bg-amber-500" : "bg-emerald-500"

  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(used)}
      aria-valuetext={`${used.toFixed(0)}% used`}
      className="mt-auto flex h-2 w-full gap-1"
    >
      <div
        data-slot="progress-fill"
        style={{ flexGrow: used, flexBasis: 0 }}
        className={`h-full overflow-clip rounded-[2px] bg-gradient-to-b from-white/20 to-transparent shadow-[inset_0_0_0_0.5px_var(--border)] transition-all ${fill}`}
      />
      <div
        data-slot="progress-remainder"
        style={{ flexGrow: remaining, flexBasis: 0 }}
        className="h-full rounded-[2px] bg-muted shadow-[inset_0_0_0_0.5px_var(--border)]"
      />
    </div>
  )
}

function WindowRow({ window: quotaWindow }: { window: QuotaWindow }) {
  const reset = resetLabel(quotaWindow.resetAt)
  const hasAmounts = quotaWindow.total !== undefined

  return (
    <div className="flex flex-1 flex-col">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] leading-5">
        <p className="flex min-w-0 items-center gap-1 font-medium text-foreground">
          <span className="truncate">{quotaWindow.label}</span>
          <span className="rounded-sm bg-emerald-500/15 px-1 text-[0.6875rem] tabular-nums text-emerald-500 shadow-[inset_0_0_0_0.5px_currentColor]">
            {quotaWindow.usedPercent.toFixed(0)}%
          </span>
        </p>
        {reset && (
          <span className="shrink-0 text-xs text-muted-foreground" title={resetTitle(quotaWindow.resetAt)}>
            {reset}
          </span>
        )}
      </div>

      <UsageBar usedPercent={quotaWindow.usedPercent} />

      {/* Amounts are a second line rather than a second bar: providers that
          denominate in dollars report exact figures, and showing "$0.32 of
          $1.20" next to the percentage is more useful than another strip. */}
      {hasAmounts && (
        <p className="mt-2 text-xs text-muted-foreground tabular-nums">
          {formatAmount(quotaWindow.used, quotaWindow.unit)} of{" "}
          {formatAmount(quotaWindow.total, quotaWindow.unit)} used ·{" "}
          {quotaWindow.remainingPercent.toFixed(0)}% left
        </p>
      )}
    </div>
  )
}

/** A window is denominated in dollars, requests, or nothing but a percentage. */
function formatAmount(value: number | undefined, unit: QuotaWindow["unit"]): string {
  if (value === undefined) return "—"
  if (unit === "USD") return `$${value.toFixed(2)}`
  if (unit === "requests") return String(Math.round(value))
  return `${value.toFixed(0)}%`
}

function QuotaCard({ account }: { account: AccountQuota }) {
  const urlName = toUrlName(account.provider)
  const logo = providerLogos[urlName]
  const label = providerLabels[urlName] ?? account.provider

  return (
    <Card className="@container/card">
      <CardHeader>
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted">
            {logo ? (
              <img
                src={logo}
                alt=""
                className="size-5 object-contain dark:grayscale dark:brightness-0 dark:invert"
              />
            ) : (
              <span className="text-xs font-bold">AI</span>
            )}
          </div>
          <div className="min-w-0">
            <CardTitle className="truncate text-base">{account.nickname ?? label}</CardTitle>
            <CardDescription className="truncate">
              {label}
              {account.plan ? ` · ${account.plan}` : ""}
            </CardDescription>
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            {account.status === "ok" ? (
              <Badge className="bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/15">
                Live
              </Badge>
            ) : (
              <Badge variant="secondary">No data</Badge>
            )}
            {account.status === "ok" && (
              <Button
                variant="ghost"
                size="icon-sm"
                title="Copy this account's quota snapshot"
                onClick={() => {
                  navigator.clipboard
                    .writeText(JSON.stringify(account, null, 2))
                    .then(() => toast.success("Quota JSON copied"))
                    .catch(() => toast.error("Could not access the clipboard"))
                }}
              >
                <Copy className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {account.status === "ok" ? (
          // Windows stack in one divided block, the way the provider's own
          // console lists them: a rule between rows instead of a gap, so the
          // three bars read as one group rather than three separate widgets.
          <section
            aria-label={`${label} usage limits`}
            className="flex min-w-0 flex-col divide-y divide-border overflow-hidden"
          >
            {account.windows.map((quotaWindow) => (
              <div key={quotaWindow.key} className="flex flex-1 flex-col px-4 py-3">
                <WindowRow window={quotaWindow} />
              </div>
            ))}
          </section>
        ) : (
          <p className="flex items-start gap-2 px-4 py-4 text-sm text-muted-foreground">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <span>{account.reason ?? "No quota data available."}</span>
          </p>
        )}
      </CardContent>
    </Card>
  )
}

export default function Quota() {
  const { data, isLoading, isError, isFetching, refetch } = useQuota()

  const accounts = data?.accounts ?? []
  const usage = data?.usage ?? []

  // Providers with a readable meter get a quota card. Everything else is
  // answered by the usage table below instead — an "unavailable" card for a
  // provider that simply bills per token was never information.
  const withQuota = accounts.filter((a) => a.status === "ok")

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">Subscription Quota</h3>
          <p className="text-sm text-muted-foreground">
            What each metered subscription has left, read from the provider's own usage surface.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isFetching && <RefreshCw className="size-4 animate-spin text-muted-foreground" />}
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-48 w-full" />
          ))}
        </div>
      ) : isError ? (
        <p className="text-sm text-muted-foreground">
          Unable to load quota. Check that the API is reachable.
        </p>
      ) : (
        <>
          {withQuota.length === 0 ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                No account has a readable meter yet. Add a GitHub Copilot, Codex or OpenCode Go
                account, then re-check.
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3">
              {withQuota.map((account) => (
                <QuotaCard key={account.accountId} account={account} />
              ))}
            </div>
          )}

          {/* Providers with no remaining-allowance API, answered by what this
              gateway actually served. */}
          {usage.length > 0 && <ProviderUsageTable rows={usage} />}

          {/*
            The console-API caveat, as a link rather than a paragraph.
            `render={<Link to="/providers" />}` makes the WHOLE row the hit
            target, so the operator does not have to aim at a word inside a
            sentence. Base UI uses a `render` prop; there is no `asChild`.
          */}
          <Item
            variant="outline"
            size="sm"
            className="mt-6"
            render={<Link to="/providers" />}
          >
            <ItemMedia>
              <KeyRoundIcon className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>OpenCode Go needs its console cookies</ItemTitle>
              <ItemDescription>
                Quota is read from <code>/console/api/go/status</code>, so the account needs
                its <code>auth</code> cookie and workspace id.
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <ChevronRightIcon className="size-4" />
            </ItemActions>
          </Item>
        </>
      )}
    </div>
  )
}

/**
 * What Waypoint served, per provider, over all time.
 *
 * This is the whole answer for a provider with no remaining-allowance API — a
 * per-token provider, or OpenCode Zen whose credit balance is not exposed. It is
 * labelled "All time" rather than taking the dashboard's range selector, because
 * a lifetime total that silently followed a control on another page would be
 * read as the wrong number.
 */
function ProviderUsageTable({ rows }: { rows: ProviderUsage[] }) {
  const appColumns = React.useMemo(() => {
    const helper = createAppColumnHelper<ProviderUsage>()
    /** Numeric columns are right-aligned and tabular so the digits line up. */
    const right = (node: React.ReactNode) => <div className="text-right tabular-nums">{node}</div>

    return helper.columns([
      helper.accessor("provider", {
        id: "provider",
        header: ({ column }) => <SortableHeader column={column} title="Provider" />,
        cell: ({ row }) => <span className="font-medium">{providerLabel(row.original.provider)}</span>,
        enableHiding: false,
      }),
      helper.accessor("requests", {
        id: "requests",
        meta: { className: "w-[11%]" },
        header: ({ column }) => <SortableHeader column={column} title="Requests" align="right" />,
        cell: ({ row }) => right(formatNumber(row.original.requests)),
      }),
      helper.accessor("inputTokens", {
        id: "inputTokens",
        meta: { className: "w-[11%]" },
        header: ({ column }) => <SortableHeader column={column} title="Input" align="right" />,
        cell: ({ row }) => right(formatNumber(row.original.inputTokens)),
      }),
      helper.accessor("outputTokens", {
        id: "outputTokens",
        meta: { className: "w-[11%]" },
        header: ({ column }) => <SortableHeader column={column} title="Output" align="right" />,
        cell: ({ row }) => right(formatNumber(row.original.outputTokens)),
      }),
      helper.accessor("cacheReadTokens", {
        id: "cacheReadTokens",
        meta: { className: "w-[11%]" },
        header: ({ column }) => (
          <SortableHeader column={column} title="Cache read" align="right" />
        ),
        // A dash rather than 0: the provider does not report cache reads at all,
        // and "0" would claim it does and found none.
        cell: ({ row }) =>
          right(
            row.original.cacheReadTokens > 0 ? (
              formatNumber(row.original.cacheReadTokens)
            ) : (
              <span className="text-muted-foreground">—</span>
            ),
          ),
      }),
      helper.accessor("cacheWriteTokens", {
        id: "cacheWriteTokens",
        meta: { className: "w-[11%]" },
        header: ({ column }) => (
          <SortableHeader column={column} title="Cache write" align="right" />
        ),
        cell: ({ row }) =>
          right(
            row.original.cacheWriteTokens > 0 ? (
              formatNumber(row.original.cacheWriteTokens)
            ) : (
              <span className="text-muted-foreground">—</span>
            ),
          ),
      }),
      helper.accessor("cost", {
        id: "cost",
        meta: { className: "w-[11%]" },
        header: ({ column }) => <SortableHeader column={column} title="Cost" align="right" />,
        cell: ({ row }) =>
          right(
            <span
              title={
                row.original.unpricedRequests > 0
                  ? `${row.original.unpricedRequests} request(s) had no catalog price and count as $0`
                  : undefined
              }
            >
              ${row.original.cost.toFixed(2)}
              {row.original.unpricedRequests > 0 && (
                <span className="text-muted-foreground"> (partial)</span>
              )}
            </span>,
          ),
      }),
    ])
  }, [])

  const totalCost = rows.reduce((sum, r) => sum + r.cost, 0)
  const totalRequests = rows.reduce((sum, r) => sum + r.requests, 0)
  const totalUnpriced = rows.reduce((sum, r) => sum + r.unpricedRequests, 0)

  return (
    <div className="mt-8">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-lg font-semibold">Usage</h3>
        <span className="text-xs text-muted-foreground">
          All time · {formatNumber(totalRequests)} requests · ${totalCost.toFixed(2)}
          {totalUnpriced > 0 && (
            <>
              {" "}
              ·{" "}
              <span title="Requests whose model had no catalog price. They are recorded at cost 0 rather than estimated.">
                {formatNumber(totalUnpriced)} unpriced
              </span>
            </>
          )}
        </span>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        These providers publish no remaining-allowance API, so this is what Waypoint itself served.
      </p>

      <DataTable
        columns={appColumns}
        data={rows}
        emptyLabel="No usage recorded yet."
        getRowId={(row) => row.provider}
        columnToggle
      />
    </div>
  )
}

/**
 * Token counts get large fast, so thousands separators are the readable form;
 * runs of zeros would make a column useless, hence the compact "1.2M".
 */
function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 10_000) return `${Math.round(n / 1_000)}K`
  return n.toLocaleString()
}