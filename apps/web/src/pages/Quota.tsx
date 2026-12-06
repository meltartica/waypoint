import { Link } from "react-router-dom"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { PageHeaderActions } from "@/components/page-header-actions"
import {
  useAccounts,
  useQuota,
  type AccountQuota,
  type ProviderUsage,
  type QuotaWindow,
} from "@/hooks/useApi"
import { providerLabels, toUrlName } from "@/pages/Providers"
import { AlertCircle, ChevronRightIcon, KeyRoundIcon, RefreshCw } from "lucide-react"
import { ProviderTile } from "@/components/provider-icon"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"

/**
 * The provider's display name, falling back to its id.
 *
 * `providerLabels` is keyed by the **URL slug** (`opencode-zen`), not the
 * provider id (`opencode_zen`), so the id has to be converted first. Single-word
 * ids like `groq` and `mistral` render either way, which is exactly why this
 * looked right until a multi-word one showed up raw.
 *
 * Which providers HAVE a meter is no longer a list here: it is `spec.quota` on
 * the server, so this page renders whatever came back with `status: "ok"` and
 * does not need to know the difference between "no meter" and "not configured".
 */
function providerLabel(provider: string): string {
  return providerLabels[toUrlName(provider)] ?? provider
}

/**
 * Reset timing, split the way the console shows it: a coarse "in 5d 5h" for the
 * scannable row, with the exact timestamp on the title attribute. Returns null
 * when the provider reports no reset, so the caller can omit the line entirely
 * rather than print "-" where a countdown belongs.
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
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] leading-5">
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
        <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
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
  if (value === undefined) return "-"
  if (unit === "USD") return `$${value.toFixed(2)}`
  if (unit === "requests") return String(Math.round(value))
  return `${value.toFixed(0)}%`
}

function QuotaCard({ account }: { account: AccountQuota }) {
  const urlName = toUrlName(account.provider)
  const label = providerLabels[urlName] ?? account.provider

  return (
    <Card className="@container/card pb-0" size="sm">
      <CardHeader className="gap-2">
        <div className="flex min-w-0 items-start gap-3">
          <ProviderTile urlName={urlName} size="md" bare className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <CardTitle className="truncate text-base">{account.nickname ?? label}</CardTitle>
            <CardDescription className="truncate">
              {label}
              {account.plan ? ` · ${account.plan}` : ""}
            </CardDescription>
          </div>
          {account.status === "ok" ? (
            <Badge className="shrink-0 bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/15">
              Live
            </Badge>
          ) : (
            <Badge variant="secondary" className="shrink-0">
              No data
            </Badge>
          )}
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
              <div key={quotaWindow.key} className="flex flex-1 flex-col px-3 py-2.5">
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
  // Account CONFIGURATION, which the quota payload does not carry — it only
  // reports what each provider's meter returned, not how the account is set up.
  const { data: accountRows } = useAccounts()

  const accounts = data?.accounts ?? []
  const usage = data?.usage ?? []
  const metered = data?.meteredProviders ?? []

  // Providers with a readable meter get a quota card. Everything else is
  // answered by the usage table below instead — an "unavailable" card for a
  // provider that simply bills per token was never information.
  const withQuota = accounts.filter((a) => a.status === "ok")

  /**
   * Should the "OpenCode Go needs its console cookies" prompt be shown?
   *
   * Only when the account is set up enough to USE but not enough to READ its
   * quota — an API key present, console cookies absent. That is the one state
   * where the prompt is actionable: the operator has already wired the provider
   * up, and the only thing missing is the credential the console API needs.
   *
   * Deliberately hidden in the other two states:
   *   - **Already configured** — nothing to do, so the row is noise on every
   *     visit. This is the common case once someone has set it up.
   *   - **No API key either** — the provider is not in use at all, and prompting
   *     for console cookies before the account can serve a single request is
   *     backwards. Setting up the key comes first.
   *
   * `apiKeyMasked` and `hasSessionCookie` come from `GET /accounts`, which
   * exposes only a masked key and a boolean for the cookie — the credential
   * itself never leaves the API.
   */
  const needsOpenCodeCookies = (accountRows ?? []).some((a: any) => {
    if (a.provider !== "opencode_go") return false
    const hasApiKey = !!a.apiKeyMasked
    // The console API needs BOTH the cookie and the workspace id; either one
    // missing means the meter cannot be read.
    const hasConsoleAccess = !!a.hasSessionCookie && !!a.orgId
    return hasApiKey && !hasConsoleAccess
  })

  return (
    <div className="w-full space-y-8">
      {/*
        No page heading and no lede: the app header already prints "Quota", and a
        second title above it only pushed the figures down. The one control lives in
        the header slot, where the console puts page-owned actions - icon only, like
        the MCP page, because the icon is the label.
      */}
      <PageHeaderActions>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => refetch()}
          disabled={isFetching}
          title="Refresh quota"
          aria-label="Refresh quota"
        >
          {/* The refresh icon IS the progress indicator: it spins while the
              request is in flight. */}
          <RefreshCw className={`size-3.5 ${isFetching ? "animate-spin" : ""}`} />
        </Button>
      </PageHeaderActions>

      <section className="space-y-4">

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
                <CardContent className="p-0">
                  {/*
                    The providers named here come from the server (`spec.quota`),
                    not from a list in this file: a hardcoded sentence goes stale
                    the moment a provider gains or loses a meter, and then it
                    tells the operator to add an account of a kind the gateway no
                    longer reads.
                  */}
                  <Empty className="w-full border">
                    <EmptyHeader>
                      <EmptyTitle>No account has a readable meter yet</EmptyTitle>
                      {metered.length > 0 ? (
                        <EmptyDescription>
                          Add a {metered.map(providerLabel).join(", ")} account, then re-check.
                        </EmptyDescription>
                      ) : null}
                    </EmptyHeader>
                  </Empty>
                </CardContent>
              </Card>
            ) : (
              <div className="grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3">
                {withQuota.map((account) => (
                  <QuotaCard key={account.accountId} account={account} />
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {/* Providers with no remaining-allowance API, answered by what this
          gateway actually served. */}
      {usage.length > 0 && <ProviderUsageCards rows={usage} />}

      {/*
        The console-API caveat, as a link rather than a paragraph.
        `render={<Link to="/providers" />}` makes the WHOLE row the hit
        target, so the operator does not have to aim at a word inside a
        sentence. Base UI uses a `render` prop; there is no `asChild`.

        Rendered only while it is actionable — see `needsOpenCodeCookies`.
        Rendered even when the request failed: the reason the meter is
        unreadable is exactly what the reader needs then.
      */}
      {needsOpenCodeCookies && (
        <Item variant="outline" size="sm" render={<Link to="/providers" />}>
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
      )}
    </div>
  )
}

/**
 * What Waypoint served, per provider, over all time, as cards.
 *
 * Cards rather than a table because the interesting comparison is inside each
 * provider, not across columns: cost, requests and the token split are four facts
 * about one provider, and a seven-column table asked the reader to hold a row in
 * their head to answer "what did this one cost". Each card carries the provider's
 * own logo, so a glance finds it without reading.
 *
 * Ordered by cost, descending. The table's sortable headers went with the table;
 * the only ordering anyone asked for here is "what is expensive", and a default
 * beats a control nobody clicks.
 *
 * "All time" is still the scope and it is written on each card rather than in a
 * header line: it does not take the dashboard's range selector, because a lifetime
 * total that followed a control on another page would be read as the wrong number.
 */
function ProviderUsageCards({ rows }: { rows: ProviderUsage[] }) {
  const ordered = [...rows].sort((a, b) => b.cost - a.cost);

  return (
    <section className="space-y-4">
      <h3 className="text-lg font-semibold">Usage</h3>
      <div className="grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3">
        {ordered.map((row) => (
          <ProviderUsageCard key={row.provider} row={row} />
        ))}
      </div>
    </section>
  );
}

function ProviderUsageCard({ row }: { row: ProviderUsage }) {
  const urlName = toUrlName(row.provider);
  const label = providerLabels[urlName] ?? row.provider;

  /*
   * Only the figures this provider actually reported. Cache rows used to be four
   * permanent lines with "-" in two of them; a card that always reserves space for
   * something the provider does not measure makes every card taller than its data.
   * A model's token split is one glance, so it is one line that wraps.
   */
  const stats = [
    { key: "in", label: "Input", value: formatNumber(row.inputTokens) },
    { key: "out", label: "Output", value: formatNumber(row.outputTokens) },
    ...(row.cacheReadTokens > 0
      ? [{ key: "cr", label: "Cache read", value: formatNumber(row.cacheReadTokens) }]
      : []),
    ...(row.cacheWriteTokens > 0
      ? [{ key: "cw", label: "Cache write", value: formatNumber(row.cacheWriteTokens) }]
      : []),
  ];

  return (
    <Card className="@container/card pb-0" size="sm">
      <CardHeader>
        <div className="flex min-w-0 items-start gap-3">
          <ProviderTile urlName={urlName} size="md" bare className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <CardTitle className="truncate text-base">{label}</CardTitle>
            <CardDescription className="tabular-nums">
              {formatNumber(row.requests)} requests
            </CardDescription>
          </div>
          <div className="shrink-0 text-end">
            <p className="text-base font-semibold tabular-nums">${row.cost.toFixed(2)}</p>
            {/*
              A partial figure says so on the card, where the number is, instead of
              in a header line the reader has to hold against each row.
            */}
            <p
              className="text-[0.6875rem] text-muted-foreground"
              title={
                row.unpricedRequests > 0
                  ? "Requests whose model had no catalog price. They are recorded at cost 0 rather than estimated."
                  : undefined
              }
            >
              {row.unpricedRequests > 0
                ? `${formatNumber(row.unpricedRequests)} unpriced`
                : "all priced"}
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {/*
          Two columns of label-over-figure, not a run of `in 12.4K · out 3.2K` with dots
          between them: a labelled column can be read at a glance and compared down the
          grid, and the figure is the thing the eye should land on first. Providers that
          report no cache simply fill two cells instead of four - the grid is the same
          shape either way, so cards in a row stay aligned.
        */}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 border-t px-3 py-2.5">
          {stats.map((stat) => (
            <div key={stat.key} className="min-w-0">
              <dt className="text-[11px] text-muted-foreground">{stat.label}</dt>
              <dd className="text-sm font-semibold tabular-nums">{stat.value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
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
