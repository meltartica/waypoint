/**
 * Public model data page (/data/:company/:model): usage graph, per-1M costs,
 * cache ratio, session cost, speed and provider breakdown for one model.
 */
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Stat } from "@/components/stat-strip";
import { DataBreadcrumb } from "@/components/data-breadcrumb";
import { DataCardHeader } from "@/components/data-card-header";
import { DataPageShell } from "@/components/data-page-shell";
import { ModelLogo } from "@/components/model-logo";
import { ProviderIcon, providerLabelFor } from "@/components/provider-icon";
import { toUrlName } from "@/pages/Providers";
import {
  formatCompact,
  formatMs,
  formatPercent,
  formatSpeed,
  formatUsd,
  UsageGraph,
  type DataModel,
} from "./Data";

interface ModelData {
  generatedAt: string;
  windowDays: number;
  company: { name: string; slug: string };
  model: DataModel;
  providers: Array<{ provider: string; requests: number; tokens: number; cost: number }>;
  days: Array<{ date: string; tokens: number; totalTokens: number }>;
}

export default function DataModelPage() {
  const { company: companySlug = "", model: modelSlug = "" } = useParams();
  const [data, setData] = useState<ModelData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch(`/api/data/${encodeURIComponent(companySlug)}/${encodeURIComponent(modelSlug)}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 404 ? "Model not found" : `HTTP ${response.status}`);
        return response.json();
      })
      .then((payload) => {
        if (!controller.signal.aborted) {
          setData(payload as ModelData);
          setLoading(false);
          document.title = `${(payload as ModelData).model.name} Data - Waypoint`;
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load model data");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [companySlug, modelSlug]);

  const graph = useMemo(() => {
    if (!data) return { series: [], days: [] };
    return {
      series: [{ slug: data.model.slug, name: data.model.name, company: data.company.name, companySlug: data.company.slug }],
      days: data.days.map((day) => ({
        date: day.date,
        totalTokens: day.totalTokens,
        values: { [data.model.slug]: day.tokens },
        otherTokens: 0,
      })),
    };
  }, [data]);

  return (
    <DataPageShell>
      <div className="space-y-6">
        <header className="min-w-0 space-y-3">
          <DataBreadcrumb
            trail={[
              {
                label: data?.company.name ?? companySlug,
                to: `/data/${data?.company.slug ?? companySlug}`,
              },
              { label: data?.model.name ?? "Model" },
            ]}
          />
          <div className="flex items-center gap-3">
            <ModelLogo company={data?.model.company ?? ""} size={46} />
            <div className="min-w-0 space-y-1">
              <h1 className="break-words text-2xl font-semibold tracking-tight sm:text-3xl">
                {data?.model.name ?? "Model"}
              </h1>
              <p className="text-sm text-muted-foreground">
                {data?.model.company ?? ""} model usage across the gateway.
              </p>
            </div>
          </div>
        </header>
        {loading && !data ? (
          <div className="space-y-4"><Skeleton className="h-8 w-56" /><Skeleton className="h-64 w-full rounded-xl" /></div>
        ) : null}
        {!data && error ? (
          <Card><CardContent className="space-y-3 py-6"><p role="alert" className="text-sm text-destructive">{error}</p><Link to="/data" className="text-sm underline">Back to Data</Link></CardContent></Card>
        ) : null}
        {data ? (
          <>
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
              <Stat label="Tokens" value={formatCompact(data.model.tokens)} hint={formatPercent(data.model.share) + " of gateway"} />
              <Stat label="Requests" value={formatCompact(data.model.requests)} />
              <Stat label="Cost" value={formatUsd(data.model.cost)} hint={`${formatUsd(data.model.costPer1MTokens)} / 1M tokens`} />
              <Stat label="Cache ratio" value={formatPercent(data.model.cacheRatio)} hint={`${formatCompact(data.model.cacheReadTokens)} cached`} />
              <Stat label="Session cost" value={formatUsd(data.model.sessionCost)} hint={`${formatCompact(data.model.sessionTokens)} tokens / session`} />
              <Stat label="Speed" value={formatSpeed(data.model.tokensPerSecond)} hint={`${formatMs(data.model.avgLatencyMs)} avg / ${formatMs(data.model.medianTtftMs)} TTFT`} />
            </dl>
            <Card className="min-w-0 shadow-xs">
              <DataCardHeader
                title="Daily Tokens"
                description="Token usage by day over the last 14 days."
              />
              <CardContent><UsageGraph series={graph.series} days={graph.days} /></CardContent>
            </Card>
            <div className="grid min-w-0 gap-5 lg:grid-cols-2">
              <Card className="min-w-0 shadow-xs">
                <DataCardHeader
                  title="Token Cost"
                  description="Pricing and cache metrics for this model."
                />
                <CardContent>
                  <dl className="grid grid-cols-2 gap-3">
                    <Stat label="Cost per 1M tokens" value={formatUsd(data.model.costPer1MTokens)} />
                    <Stat label="Cache ratio" value={formatPercent(data.model.cacheRatio)} />
                    <Stat label="Input tokens" value={formatCompact(data.model.inputTokens)} />
                    <Stat label="Output tokens" value={formatCompact(data.model.outputTokens)} />
                  </dl>
                </CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs">
                <DataCardHeader
                  title="Providers"
                  description="Gateway upstreams serving this model."
                />
                <CardContent>
                  {data.providers.length === 0 ? <p className="text-sm text-muted-foreground">No provider data yet.</p> : (
                    <ul className="space-y-2">
                      {data.providers.map((row) => (
                        <li
                          key={row.provider}
                          className="flex items-center gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
                        >
                          <ProviderIcon urlName={toUrlName(row.provider)} size="md" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{providerLabelFor(row.provider)}</p>
                            <p className="text-xs tabular-nums text-muted-foreground">
                              {formatCompact(row.requests)} requests
                            </p>
                          </div>
                          <div className="shrink-0 text-right tabular-nums">
                            <p className="text-sm font-semibold">{formatCompact(row.tokens)} tokens</p>
                            <p className="text-xs text-muted-foreground">{formatUsd(row.cost)}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          </>
        ) : null}
      </div>
    </DataPageShell>
  );
}
