/**
 * Public /data dashboard: model and company stacked usage graphs, horizontally
 * scrollable model and company leaderboards, cache ratio, token cost, session
 * cost, model speed, and geographic breakdown from aggregated gateway requests.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Stat } from "@/components/stat-strip";
import { DataCardHeader } from "@/components/data-card-header";
import { DataPageShell } from "@/components/data-page-shell";
import { ModelLogo } from "@/components/model-logo";
import { UsageGraph, type GraphDay, type GraphSeries } from "@/components/usage-graph";
import { formatCompact, formatMs, formatPercent, formatSpeed, formatUsd } from "@/lib/data-format";
import { cn } from "@/lib/utils";
export { UsageGraph };
export { formatCompact, formatDecimal, formatMs, formatPercent, formatSpeed, formatTimestamp, formatUsd } from "@/lib/data-format";

export interface DataSummary {
  requests: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  unpricedRequests: number;
  costPer1MTokens: number;
  cacheRatio: number;
  avgCostPerRequest: number;
}
export interface DataModel {
  name: string;
  slug: string;
  company: string;
  companySlug: string;
  providers: string[];
  requests: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  share: number;
  costPer1MTokens: number;
  cacheRatio: number;
  sessionCost: number;
  sessionTokens: number;
  tokensPerSecond: number;
  avgLatencyMs: number;
  medianTtftMs: number | null;
}
export interface DataCompany {
  name: string;
  slug: string;
  requests: number;
  tokens: number;
  cost: number;
  models: number;
  tokenShare: number;
  requestShare: number;
  costShare: number;
}
export interface GatewayData {
  generatedAt: string;
  windowDays: number;
  summary: DataSummary;
  models: DataModel[];
  companies: DataCompany[];
  graph: { series: GraphSeries[]; days: GraphDay[] };
  geographicBreakdown: Array<{
    location: string;
    requests: number;
    share: number;
    tokens: number;
    cost: number;
  }>;
}

function barWidth(ratio: number): string {
  const pct = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) * 100 : 0;
  return `${pct}%`;
}

function ShareBar({
  value,
  className,
  barClassName,
}: {
  value: number;
  className?: string;
  barClassName?: string;
}) {
  return (
    <div
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
      aria-hidden
    >
      <div
        className={cn("h-full rounded-full bg-primary transition-[width] duration-500", barClassName)}
        style={{ width: barWidth(value) }}
      />
    </div>
  );
}

const RANK_LIMIT = 6;

function RankedRow({
  href,
  company,
  name,
  value,
  barValue,
  detail,
  barClassName,
}: {
  href: string;
  company: string;
  name: string;
  value: string;
  barValue: number;
  detail: string;
  barClassName?: string;
}) {
  return (
    <li className="space-y-2 rounded-xl border border-border/55 bg-muted/20 px-3 py-2.5 transition-colors hover:bg-muted/35">
      <div className="flex items-center justify-between gap-3">
        <Link
          to={href}
          className="flex min-w-0 items-center gap-2 text-sm font-medium hover:underline"
        >
          <ModelLogo company={company} size={20} bare />
          <span className="truncate">{name}</span>
        </Link>
        <span className="shrink-0 text-base font-semibold tracking-tight tabular-nums">
          {value}
        </span>
      </div>
      <ShareBar value={barValue} className="h-2" barClassName={barClassName} />
      <p className="text-xs leading-relaxed tabular-nums text-muted-foreground">{detail}</p>
    </li>
  );
}

function EmptyData() {
  return <p className="py-6 text-center text-sm text-muted-foreground">No request data yet.</p>;
}

function LoadingBlock() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading gateway data">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="rounded-xl border border-border bg-card px-4 py-3 shadow-xs">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="mt-2 h-7 w-24" />
          </div>
        ))}
      </div>
      <div className="rounded-xl border border-border bg-card p-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-3 h-64 w-full" />
      </div>
    </div>
  );
}

/** Horizontally scrollable compact model leaderboard cards. */
export function ModelLeaderboard({ models, limit }: { models: DataModel[]; limit?: number }) {
  const rows = limit ? models.slice(0, limit) : models;
  if (rows.length === 0) return <EmptyData />;
  return (
    <ScrollArea className="w-full" viewportClassName="pb-3">
      <div className="flex w-max gap-3">
        {rows.map((row, index) => (
          <Link
            key={`${row.companySlug}-${row.slug}`}
            to={`/data/${row.companySlug}/${row.slug}`}
            className="block w-48 shrink-0 rounded-xl border border-border/70 bg-background/40 p-3 transition-colors hover:bg-muted/40"
          >
            <div className="flex items-center gap-2.5">
              <div className="relative shrink-0">
                <ModelLogo company={row.company} size={34} />
                <span className="absolute -left-1 -top-1 flex size-4 items-center justify-center rounded-full bg-background text-[9px] font-semibold tabular-nums text-muted-foreground ring-1 ring-border">
                  {index + 1}
                </span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium" title={row.name}>{row.name}</p>
                <div className="mt-0.5 flex items-center justify-between gap-2">
                  <span className="truncate text-xs text-muted-foreground">{row.company}</span>
                  <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                    {formatPercent(row.share)}
                  </span>
                </div>
              </div>
            </div>
            <ShareBar className="mt-2.5" value={row.share} />
            <div className="mt-2 flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">{formatCompact(row.requests)} requests</span>
              <span className="font-medium">{formatCompact(row.tokens)} tokens</span>
            </div>
          </Link>
        ))}
      </div>
    </ScrollArea>
  );
}

export function CacheRatioList({ models }: { models: DataModel[] }) {
  const rows = [...models]
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.cacheRatio - a.cacheRatio)
    .slice(0, RANK_LIMIT);
  if (rows.length === 0) return <EmptyData />;
  return (
    <ul className="space-y-2">
      {rows.map((row) => (
        <RankedRow
          key={row.slug}
          href={`/data/${row.companySlug}/${row.slug}`}
          company={row.company}
          name={row.name}
          value={formatPercent(row.cacheRatio).replace(".0%", "%")}
          barValue={row.cacheRatio}
          barClassName="bg-emerald-500"
          detail={`${formatCompact(row.cacheReadTokens)} cached of ${formatCompact(row.inputTokens + row.cacheReadTokens)} input tokens`}
        />
      ))}
    </ul>
  );
}

export function TokenCostList({ models }: { models: DataModel[] }) {
  const rows = [...models]
    .sort((a, b) => b.costPer1MTokens - a.costPer1MTokens)
    .slice(0, RANK_LIMIT);
  const max = Math.max(0, ...rows.map((row) => row.costPer1MTokens)) || 1;
  if (rows.length === 0) return <EmptyData />;
  return (
    <ul className="space-y-2">
      {rows.map((row) => (
        <RankedRow
          key={row.slug}
          href={`/data/${row.companySlug}/${row.slug}`}
          company={row.company}
          name={row.name}
          value={formatUsd(row.costPer1MTokens)}
          barValue={row.costPer1MTokens / max}
          barClassName="bg-amber-500"
          detail={`${formatUsd(row.cost)} total spend / ${formatCompact(row.tokens)} tokens`}
        />
      ))}
    </ul>
  );
}

export function SessionCostList({ models }: { models: DataModel[] }) {
  const rows = models
    .filter((row) => row.sessionTokens > 0 || row.sessionCost > 0)
    .sort((a, b) => a.sessionCost - b.sessionCost || a.sessionTokens - b.sessionTokens)
    .slice(0, RANK_LIMIT);
  if (rows.length === 0) return <EmptyData />;
  const maxCost = Math.max(0, ...rows.map((row) => row.sessionCost)) || 1;
  const maxTokens = Math.max(0, ...rows.map((row) => row.sessionTokens)) || 1;
  return (
    <div className="min-w-0 space-y-2">
      <div className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_minmax(0,1fr)] gap-2 px-3 text-[11px] font-medium text-muted-foreground sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,1fr)] sm:gap-4 sm:text-xs">
        <span>Model</span>
        <span>Cost / session</span>
        <span>Tokens / session</span>
      </div>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li
            key={row.slug}
            className="grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 rounded-xl border border-border/55 bg-muted/20 px-3 py-2.5 transition-colors hover:bg-muted/35 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,1fr)] sm:gap-4"
          >
            <Link
              to={`/data/${row.companySlug}/${row.slug}`}
              className="flex min-w-0 items-center gap-2 text-xs font-medium hover:underline sm:text-sm"
            >
              <ModelLogo company={row.company} size={20} bare />
              <span className="truncate">{row.name}</span>
            </Link>
            <div className="min-w-0 space-y-1">
              <span className="block whitespace-nowrap text-xs font-semibold tabular-nums sm:text-sm">
                {formatUsd(row.sessionCost)}
              </span>
              <ShareBar
                value={row.sessionCost / maxCost}
                className="h-2"
                barClassName="bg-rose-500"
              />
            </div>
            <div className="min-w-0 space-y-1">
              <span className="block whitespace-nowrap text-xs font-semibold tabular-nums sm:text-sm">
                {formatCompact(row.sessionTokens)}
              </span>
              <ShareBar
                value={row.sessionTokens / maxTokens}
                className="h-2"
                barClassName="bg-sky-500"
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ModelSpeedList({ models }: { models: DataModel[] }) {
  const rows = [...models]
    .filter((row) => row.tokensPerSecond > 0)
    .sort((a, b) => b.tokensPerSecond - a.tokensPerSecond)
    .slice(0, RANK_LIMIT);
  const max = Math.max(0, ...rows.map((row) => row.tokensPerSecond)) || 1;
  if (rows.length === 0) return <EmptyData />;
  return (
    <ul className="space-y-2">
      {rows.map((row) => (
        <RankedRow
          key={row.slug}
          href={`/data/${row.companySlug}/${row.slug}`}
          company={row.company}
          name={row.name}
          value={formatSpeed(row.tokensPerSecond)}
          barValue={row.tokensPerSecond / max}
          detail={`${formatMs(row.avgLatencyMs)} avg latency / ${formatMs(row.medianTtftMs)} median TTFT`}
        />
      ))}
    </ul>
  );
}

function normalizeData(raw: unknown): GatewayData {
  const data = (raw ?? {}) as Partial<GatewayData>;
  return {
    generatedAt: typeof data.generatedAt === "string" ? data.generatedAt : "",
    windowDays: Number.isFinite(data.windowDays) ? Number(data.windowDays) : 30,
    summary: data.summary ?? {
      requests: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, cost: 0, unpricedRequests: 0, costPer1MTokens: 0, cacheRatio: 0, avgCostPerRequest: 0,
    },
    models: Array.isArray(data.models) ? data.models : [],
    companies: Array.isArray(data.companies) ? data.companies : [],
    graph: {
      series: Array.isArray(data.graph?.series) ? data.graph.series : [],
      days: Array.isArray(data.graph?.days) ? data.graph.days : [],
    },
    geographicBreakdown: Array.isArray(data.geographicBreakdown)
      ? data.geographicBreakdown
      : [],
  };
}

export default function Data() {
  const [data, setData] = useState<GatewayData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  useEffect(() => {
    document.title = "Data - Waypoint";
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch("/api/data", { signal: controller.signal, headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((payload) => {
        if (!controller.signal.aborted) {
          setData(normalizeData(payload));
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load gateway data");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [reloadToken]);

  const refresh = () => setReloadToken((value) => value + 1);
  const companySeries = useMemo(
    () => data?.companies.map((c) => ({ slug: c.slug, name: c.name, company: c.name, companySlug: c.slug })) ?? [],
    [data],
  );

  return (
    <DataPageShell>
      <div className="space-y-6">
        <header className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
              Gateway Data
            </h1>
            {data ? <Badge variant="secondary">Last {data.windowDays} days</Badge> : null}
          </div>
          <p className="text-sm/relaxed text-muted-foreground">
            Aggregate usage from gateway requests.
          </p>
        </header>

        {loading && !data ? <LoadingBlock /> : null}
        {!data && error ? (
          <Card>
            <CardContent className="flex flex-col items-start gap-3 py-6">
              <p role="alert" className="text-sm text-destructive">Could not load gateway data: {error}</p>
              <Button variant="outline" size="sm" onClick={refresh}>Try again</Button>
            </CardContent>
          </Card>
        ) : null}

        {data ? (
          <>
            {error ? <p role="alert" className="text-sm text-destructive">Could not refresh gateway data: {error}</p> : null}
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat label="Requests" value={formatCompact(data.summary.requests)} hint={data.summary.unpricedRequests > 0 ? `${formatCompact(data.summary.unpricedRequests)} unpriced` : undefined} />
              <Stat label="Tokens" value={formatCompact(data.summary.tokens)} hint={`${formatCompact(data.summary.inputTokens)} in / ${formatCompact(data.summary.outputTokens)} out`} />
              <Stat label="Cost" value={formatUsd(data.summary.cost)} hint={`${formatUsd(data.summary.avgCostPerRequest)} avg per request`} />
              <Stat label="Cost per 1M tokens" value={formatUsd(data.summary.costPer1MTokens)} />
              <Stat label="Cache ratio" value={formatPercent(data.summary.cacheRatio)} hint={`${formatCompact(data.summary.cacheReadTokens)} cached tokens`} />
              <Stat label="Models tracked" value={formatCompact(data.models.length)} hint={`${data.companies.length} companies`} />
            </dl>

            <Card className="min-w-0 shadow-xs">
              <DataCardHeader
                title="Top Models"
                description="Token usage by model over the last 14 days, stacked daily."
              />
              <CardContent className="min-w-0 space-y-4">
                <UsageGraph series={data.graph.series} days={data.graph.days} />
                <ModelLeaderboard models={data.models} limit={12} />
              </CardContent>
            </Card>

            <Card className="min-w-0 shadow-xs">
              <DataCardHeader
                title="Market Share by Company"
                description="Daily share of tokens by the company behind each model, not the gateway provider."
              />
              <CardContent className="min-w-0 space-y-4">
                <UsageGraph series={companySeries} days={data.graph.days} kind="company" />
                <ScrollArea className="w-full" viewportClassName="pb-3">
                  <div className="flex w-max gap-3">
                    {data.companies.map((company, index) => (
                      <Link
                        key={company.slug}
                        to={`/data/${company.slug}`}
                        className="block w-48 shrink-0 rounded-xl border border-border/70 bg-background/40 p-3 transition-colors hover:bg-muted/40"
                      >
                        <div className="flex items-center gap-2.5">
                          <div className="relative shrink-0">
                            <ModelLogo company={company.name} size={34} />
                            <span className="absolute -left-1 -top-1 flex size-4 items-center justify-center rounded-full bg-background text-[9px] font-semibold tabular-nums text-muted-foreground ring-1 ring-border">
                              {index + 1}
                            </span>
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{company.name}</p>
                            <div className="mt-0.5 flex items-center justify-between gap-2">
                              <span className="truncate text-xs text-muted-foreground">
                                {formatCompact(company.models)} models
                              </span>
                              <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                                {formatPercent(company.tokenShare)}
                              </span>
                            </div>
                          </div>
                        </div>
                        <ShareBar className="mt-2.5" value={company.tokenShare} />
                        <div className="mt-2 flex items-center justify-between gap-2 text-xs tabular-nums">
                          <span className="text-muted-foreground">
                            {formatCompact(company.requests)} requests
                          </span>
                          <span className="font-medium">{formatCompact(company.tokens)} tokens</span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </ScrollArea>
              </CardContent>
            </Card>

            <div className="grid min-w-0 gap-5 lg:grid-cols-2 xl:grid-cols-12">
              <Card className="min-w-0 shadow-xs xl:col-span-4">
                <DataCardHeader
                  title="Cache Ratio"
                  description="Share of input tokens served from cache."
                />
                <CardContent><CacheRatioList models={data.models} /></CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs xl:col-span-4">
                <DataCardHeader
                  title="Token Cost"
                  description="Price per 1M tokens by model."
                />
                <CardContent><TokenCostList models={data.models} /></CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs lg:col-span-2 xl:col-span-4">
                <DataCardHeader
                  title="Model Speed"
                  description="Throughput and time to first token by model."
                />
                <CardContent><ModelSpeedList models={data.models} /></CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs lg:col-span-2 xl:col-span-12">
                <DataCardHeader
                  title="Session Cost"
                  description="Average cost and token use per session, lowest first."
                />
                <CardContent><SessionCostList models={data.models} /></CardContent>
              </Card>
            </div>

            <Card className="min-w-0 shadow-xs">
              <DataCardHeader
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
                          <span className="break-words text-sm font-medium">{row.location || "Unknown"}</span>
                          <span className="shrink-0 text-sm font-semibold tabular-nums">{formatPercent(row.share)}</span>
                        </div>
                        <ShareBar value={row.share} />
                        <p className="text-xs text-muted-foreground tabular-nums break-words">
                          {formatCompact(row.requests)} requests / {formatCompact(row.tokens)} tokens / {formatUsd(row.cost)}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            {data.models.length === 0 ? <EmptyData /> : null}
          </>
        ) : null}
      </div>
    </DataPageShell>
  );
}
