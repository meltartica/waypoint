import { useEffect, useState, type ReactNode } from "react"
import { RefreshCw } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Stat } from "@/components/stat-strip"

export interface GatewayDataSummary {
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cost: number
  unpricedRequests: number
  costPer1MTokens: number
  cacheRatio: number
  avgCostPerRequest: number
}

export interface GatewayTopModel {
  model: string
  provider: string
  requests: number
  tokens: number
  cost: number
  share: number
  costPer1MTokens: number
  tokensPerSecond: number
  avgLatencyMs: number
  medianTtftMs: number
}

export interface GatewayModelSpeed {
  model: string
  provider: string
  requests: number
  tokens: number
  tokensPerSecond: number
  avgLatencyMs: number
  medianTtftMs: number
}

export interface GatewaySessionCost {
  sessions: number
  avgCost: number
  medianCost: number
  avgRequestsPerSession: number
}

export interface GatewayRetention {
  cohorts: Array<{
    weekStart: string
    activeUsers: number
    retainedUsers: number
    retentionRate: number
  }>
  averageRetention: number
}

export interface GatewayMarketShare {
  provider: string
  requests: number
  tokens: number
  cost: number
  requestShare: number
  tokenShare: number
  costShare: number
}

export interface GatewayGeoRow {
  location: string
  requests: number
  share: number
  tokens: number
  cost: number
}

export interface GatewayData {
  generatedAt: string
  windowDays: number
  summary: GatewayDataSummary
  topModels: GatewayTopModel[]
  modelSpeed: GatewayModelSpeed[]
  sessionCost: GatewaySessionCost
  weeklyRetention: GatewayRetention
  marketShare: GatewayMarketShare[]
  geographicBreakdown: GatewayGeoRow[]
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return "-"
  const abs = Math.abs(value)
  const units = [
    { size: 1_000_000_000, suffix: "B" },
    { size: 1_000_000, suffix: "M" },
    { size: 1_000, suffix: "K" },
  ] as const
  for (const { size, suffix } of units) {
    if (abs >= size) {
      const scaled = value / size
      const text = Math.abs(scaled) >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)
      return `${text.replace(/\.0$/, "")}${suffix}`
    }
  }
  return String(Math.round(value))
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "-"
  const digits = Math.abs(value) > 0 && Math.abs(value) < 1 ? 4 : 2
  return `$${value.toFixed(digits)}`
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "-"
  return `${(value * 100).toFixed(1)}%`
}

export function formatMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-"
  return `${Math.round(value)} ms`
}

export function formatSpeed(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-"
  return `${value.toFixed(1)} tok/s`
}

export function formatDecimal(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "-"
  return value.toFixed(digits)
}

export function formatWeek(value: string | null | undefined): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
}

function normalizeData(raw: unknown): GatewayData {
  const summary =
    raw && typeof raw === "object" && "summary" in raw
      ? (raw as { summary?: unknown }).summary
      : null
  if (!summary || typeof summary !== "object") {
    throw new Error("Unexpected response")
  }
  const data = raw as Partial<GatewayData>
  const retention = data.weeklyRetention
  return {
    generatedAt: typeof data.generatedAt === "string" ? data.generatedAt : "",
    windowDays: Number.isFinite(data.windowDays) ? Number(data.windowDays) : 30,
    summary: summary as GatewayDataSummary,
    topModels: Array.isArray(data.topModels) ? data.topModels : [],
    modelSpeed: Array.isArray(data.modelSpeed) ? data.modelSpeed : [],
    sessionCost: {
      sessions: 0,
      avgCost: 0,
      medianCost: 0,
      avgRequestsPerSession: 0,
      ...(data.sessionCost ?? {}),
    },
    weeklyRetention: {
      cohorts: Array.isArray(retention?.cohorts) ? retention.cohorts : [],
      averageRetention: retention?.averageRetention ?? 0,
    },
    marketShare: Array.isArray(data.marketShare) ? data.marketShare : [],
    geographicBreakdown: Array.isArray(data.geographicBreakdown)
      ? data.geographicBreakdown
      : [],
  }
}

function barWidth(ratio: number): string {
  const pct = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) * 100 : 0
  return `${pct}%`
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] leading-tight text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium tabular-nums break-words">{value}</dd>
    </div>
  )
}

function ShareBar({ value }: { value: number }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
      <div className="h-full rounded-full bg-primary" style={{ width: barWidth(value) }} />
    </div>
  )
}

function CardHeaderRow({
  title,
  description,
  badge,
}: {
  title: string
  description: string
  badge?: ReactNode
}) {
  return (
    <CardHeader>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        {badge ? <div className="shrink-0">{badge}</div> : null}
      </div>
    </CardHeader>
  )
}

function EmptyData() {
  return (
    <p className="py-6 text-center text-sm text-muted-foreground">No request data yet.</p>
  )
}

function DataSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading gateway data">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }).map((_, index) => (
          <div
            key={index}
            className="rounded-xl border border-border bg-card px-4 py-3 shadow-xs"
          >
            <Skeleton className="h-3 w-16" />
            <Skeleton className="mt-2 h-7 w-24" />
            <Skeleton className="mt-2 h-3 w-20" />
          </div>
        ))}
      </div>
      <div className="grid min-w-0 gap-6 lg:grid-cols-3">
        <Card className="min-w-0 lg:col-span-3">
          <CardHeader className="space-y-2">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-64 max-w-full" />
          </CardHeader>
          <CardContent className="space-y-3">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="space-y-2 rounded-lg border border-border/60 p-3">
                <div className="flex items-center justify-between gap-3">
                  <Skeleton className="h-4 w-40 max-w-[60%]" />
                  <Skeleton className="h-4 w-14" />
                </div>
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-1.5 w-full" />
              </div>
            ))}
          </CardContent>
        </Card>
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader className="space-y-2">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-56 max-w-full" />
          </CardHeader>
          <CardContent className="space-y-3">
            {Array.from({ length: 3 }).map((_, index) => (
              <div key={index} className="space-y-2 rounded-lg border border-border/60 p-3">
                <Skeleton className="h-4 w-36 max-w-[60%]" />
                <Skeleton className="h-1.5 w-full" />
                <Skeleton className="h-3 w-48 max-w-full" />
              </div>
            ))}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader className="space-y-2">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-4 w-48 max-w-full" />
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="space-y-2">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-5 w-20" />
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

export default function Data() {
  const [data, setData] = useState<GatewayData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    document.title = "Data - Waypoint"
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    fetch("/api/data", {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      })
      .then((payload: unknown) => {
        if (controller.signal.aborted) return
        setData(normalizeData(payload))
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : "Failed to load gateway data")
        setLoading(false)
      })
    return () => controller.abort()
  }, [reloadToken])

  const refresh = () => setReloadToken((value) => value + 1)
  const initialLoading = loading && !data

  return (
    <div className="min-h-full w-full bg-background px-4 py-6 text-foreground sm:px-6 lg:px-8 lg:py-8">
      <div className="space-y-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                Gateway Data
              </h1>
              {data ? (
                <Badge variant="secondary">Last {data.windowDays} days</Badge>
              ) : null}
            </div>
            <p className="max-w-2xl text-sm/relaxed text-muted-foreground">
              Aggregate usage from gateway requests.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
        </header>

        {initialLoading ? <DataSkeleton /> : null}

        {!data && error ? (
          <Card className="min-w-0">
            <CardContent className="flex flex-col items-start gap-3 py-6">
              <p role="alert" className="text-sm text-destructive">
                Could not load gateway data: {error}
              </p>
              <Button variant="outline" size="sm" onClick={refresh}>
                Try again
              </Button>
            </CardContent>
          </Card>
        ) : null}

        {data ? (
          <>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                Could not refresh gateway data: {error}
              </p>
            ) : null}

            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat
                label="Requests"
                value={formatCompact(data.summary.requests)}
                hint={
                  data.summary.unpricedRequests > 0
                    ? `${formatCompact(data.summary.unpricedRequests)} unpriced`
                    : undefined
                }
              />
              <Stat
                label="Tokens"
                value={formatCompact(data.summary.tokens)}
                hint={`${formatCompact(data.summary.inputTokens)} in / ${formatCompact(data.summary.outputTokens)} out`}
              />
              <Stat
                label="Cost"
                value={formatUsd(data.summary.cost)}
                hint={`${formatUsd(data.summary.avgCostPerRequest)} avg per request`}
              />
              <Stat
                label="Cost per 1M tokens"
                value={formatUsd(data.summary.costPer1MTokens)}
              />
              <Stat
                label="Cache ratio"
                value={formatPercent(data.summary.cacheRatio)}
                hint={`${formatCompact(data.summary.cacheReadTokens)} read / ${formatCompact(data.summary.cacheWriteTokens)} write`}
              />
              <Stat
                label="Avg session cost"
                value={formatUsd(data.sessionCost.avgCost)}
                hint={`${formatCompact(data.sessionCost.sessions)} sessions`}
              />
            </dl>

            <div className="grid min-w-0 gap-6 lg:grid-cols-3">
              <Card className="min-w-0 lg:col-span-3">
                <CardHeaderRow
                  title="Top models"
                  description="Ranked by request share in the selected window."
                  badge={
                    data.topModels.length > 0 ? (
                      <Badge variant="secondary">{data.topModels.length} models</Badge>
                    ) : undefined
                  }
                />
                <CardContent className="min-w-0">
                  {data.topModels.length === 0 ? (
                    <EmptyData />
                  ) : (
                    <ol className="space-y-3">
                      {data.topModels.map((row, index) => (
                        <li
                          key={`${row.provider}-${row.model}-${index}`}
                          className="rounded-lg border border-border/60 p-3"
                        >
                          <div className="flex items-start gap-3">
                            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold tabular-nums">
                              {index + 1}
                            </span>
                            <div className="min-w-0 flex-1 space-y-2">
                              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                                <div className="min-w-0 space-y-1">
                                  <p className="break-words text-sm font-medium">{row.model}</p>
                                  <Badge variant="secondary">{row.provider}</Badge>
                                </div>
                                <div className="shrink-0 text-right">
                                  <p className="text-sm font-semibold tabular-nums">
                                    {formatCompact(row.requests)}
                                  </p>
                                  <p className="text-xs text-muted-foreground tabular-nums">
                                    {formatPercent(row.share)} share
                                  </p>
                                </div>
                              </div>
                              <ShareBar value={row.share} />
                            </div>
                          </div>
                          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 ps-10 sm:grid-cols-3 xl:grid-cols-6">
                            <Metric label="Tokens" value={formatCompact(row.tokens)} />
                            <Metric label="Cost" value={formatUsd(row.cost)} />
                            <Metric
                              label="Cost / 1M tokens"
                              value={formatUsd(row.costPer1MTokens)}
                            />
                            <Metric label="Speed" value={formatSpeed(row.tokensPerSecond)} />
                            <Metric label="Avg latency" value={formatMs(row.avgLatencyMs)} />
                            <Metric label="Median TTFT" value={formatMs(row.medianTtftMs)} />
                          </dl>
                        </li>
                      ))}
                    </ol>
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0 lg:col-span-2">
                <CardHeaderRow
                  title="Model speed"
                  description="Throughput and time to first token by model."
                />
                <CardContent className="min-w-0">
                  {data.modelSpeed.length === 0 ? (
                    <EmptyData />
                  ) : (
                    <ModelSpeedList rows={data.modelSpeed} />
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeaderRow
                  title="Session cost"
                  description="Estimated conversation cost across sessions in this window."
                />
                <CardContent className="min-w-0">
                  {data.sessionCost.sessions === 0 ? (
                    <EmptyData />
                  ) : (
                    <dl className="grid grid-cols-2 gap-4">
                      <Metric
                        label="Sessions"
                        value={formatCompact(data.sessionCost.sessions)}
                      />
                      <Metric label="Avg cost" value={formatUsd(data.sessionCost.avgCost)} />
                      <Metric
                        label="Median cost"
                        value={formatUsd(data.sessionCost.medianCost)}
                      />
                      <Metric
                        label="Avg requests / session"
                        value={formatDecimal(data.sessionCost.avgRequestsPerSession)}
                      />
                    </dl>
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeaderRow
                  title="Weekly retention"
                  description="Share of each week's active users still active after one week."
                  badge={
                    data.weeklyRetention.cohorts.length > 0 ? (
                      <Badge variant="secondary">
                        Avg {formatPercent(data.weeklyRetention.averageRetention)}
                      </Badge>
                    ) : undefined
                  }
                />
                <CardContent className="min-w-0">
                  {data.weeklyRetention.cohorts.length === 0 ? (
                    <EmptyData />
                  ) : (
                    <ul className="space-y-3">
                      {data.weeklyRetention.cohorts.map((cohort) => (
                        <li key={cohort.weekStart} className="space-y-1.5">
                          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                            <span className="text-sm font-medium">
                              {formatWeek(cohort.weekStart)}
                            </span>
                            <span className="text-sm font-semibold tabular-nums">
                              {formatPercent(cohort.retentionRate)}
                            </span>
                          </div>
                          <ShareBar value={cohort.retentionRate} />
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {formatCompact(cohort.retainedUsers)} of{" "}
                            {formatCompact(cohort.activeUsers)} users retained
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeaderRow
                  title="Market share"
                  description="Provider share of requests, tokens and cost."
                />
                <CardContent className="min-w-0">
                  {data.marketShare.length === 0 ? (
                    <EmptyData />
                  ) : (
                    <ul className="space-y-3">
                      {data.marketShare.map((row) => (
                        <li
                          key={row.provider}
                          className="space-y-2 rounded-lg border border-border/60 p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                            <div className="min-w-0 space-y-1">
                              <Badge variant="secondary">{row.provider}</Badge>
                              <p className="text-xs text-muted-foreground tabular-nums">
                                {formatCompact(row.requests)} requests
                              </p>
                            </div>
                            <span className="shrink-0 text-sm font-semibold tabular-nums">
                              {formatPercent(row.requestShare)}
                            </span>
                          </div>
                          <ShareBar value={row.requestShare} />
                          <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
                            <Metric label="Tokens" value={formatCompact(row.tokens)} />
                            <Metric label="Token share" value={formatPercent(row.tokenShare)} />
                            <Metric label="Cost" value={formatUsd(row.cost)} />
                            <Metric label="Cost share" value={formatPercent(row.costShare)} />
                          </dl>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeaderRow
                  title="Geographic breakdown"
                  description="Request share by inferred location."
                />
                <CardContent className="min-w-0">
                  {data.geographicBreakdown.length === 0 ? (
                    <EmptyData />
                  ) : (
                    <ul className="space-y-3">
                      {data.geographicBreakdown.map((row, index) => (
                        <li key={`${row.location}-${index}`} className="space-y-1.5">
                          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                            <span className="break-words text-sm font-medium">
                              {row.location || "Unknown"}
                            </span>
                            <span className="shrink-0 text-sm font-semibold tabular-nums">
                              {formatPercent(row.share)}
                            </span>
                          </div>
                          <ShareBar value={row.share} />
                          <p className="text-xs text-muted-foreground tabular-nums break-words">
                            {formatCompact(row.requests)} requests / {formatCompact(row.tokens)}{" "}
                            tokens / {formatUsd(row.cost)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>

            <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4 text-xs text-muted-foreground">
              <p>Aggregated over the last {data.windowDays} days.</p>
              <p>Generated {formatTimestamp(data.generatedAt)}</p>
            </footer>
          </>
        ) : null}
      </div>
    </div>
  )
}

function ModelSpeedList({ rows }: { rows: GatewayData["modelSpeed"] }) {
  const maxSpeed = Math.max(0, ...rows.map((row) => row.tokensPerSecond || 0))
  return (
    <ul className="space-y-3">
      {rows.map((row, index) => (
        <li
          key={`${row.provider}-${row.model}-${index}`}
          className="space-y-2 rounded-lg border border-border/60 p-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <div className="min-w-0 space-y-1">
              <p className="break-words text-sm font-medium">{row.model}</p>
              <Badge variant="secondary">{row.provider}</Badge>
            </div>
            <span className="shrink-0 text-sm font-semibold tabular-nums">
              {formatSpeed(row.tokensPerSecond)}
            </span>
          </div>
          <ShareBar value={maxSpeed > 0 ? row.tokensPerSecond / maxSpeed : 0} />
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4">
            <Metric label="Requests" value={formatCompact(row.requests)} />
            <Metric label="Tokens" value={formatCompact(row.tokens)} />
            <Metric label="Avg latency" value={formatMs(row.avgLatencyMs)} />
            <Metric label="Median TTFT" value={formatMs(row.medianTtftMs)} />
          </dl>
        </li>
      ))}
    </ul>
  )
}
