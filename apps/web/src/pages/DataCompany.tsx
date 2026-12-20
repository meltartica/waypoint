/**
 * Public company data page (/data/:company): model-author aggregate usage,
 * stacked model graph, model leaderboard and cache/cost/session/speed lists.
 */
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Stat } from "@/components/stat-strip";
import { DataBreadcrumb } from "@/components/data-breadcrumb";
import { DataCardHeader } from "@/components/data-card-header";
import { DataPageShell } from "@/components/data-page-shell";
import { ModelLogo } from "@/components/model-logo";
import {
  CacheRatioList,
  formatCompact,
  formatPercent,
  formatUsd,
  ModelLeaderboard,
  SessionCostList,
  TokenCostList,
  UsageGraph,
  type DataCompany,
  type DataModel,
} from "./Data";

interface CompanyData {
  generatedAt: string;
  windowDays: number;
  company: DataCompany;
  summary: {
    models: number; requests: number; tokens: number; cost: number; tokenShare: number;
    requestShare: number; costShare: number; cacheRatio: number; costPer1MTokens: number;
  };
  models: DataModel[];
  graph: { series: Array<{ slug: string; name: string; company: string; companySlug: string }>; days: Array<{ date: string; totalTokens: number; values: Record<string, number>; otherTokens: number }> };
}

export default function DataCompanyPage() {
  const { company: companySlug = "" } = useParams();
  const [data, setData] = useState<CompanyData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch(`/api/data/${encodeURIComponent(companySlug)}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 404 ? "Company not found" : `HTTP ${response.status}`);
        return response.json();
      })
      .then((payload) => {
        if (!controller.signal.aborted) {
          setData(payload as CompanyData);
          setLoading(false);
          document.title = `${(payload as CompanyData).company.name} Data - Waypoint`;
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load company data");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [companySlug]);

  return (
    <DataPageShell>
      <div className="space-y-6">
        <header className="min-w-0 space-y-3">
          <DataBreadcrumb trail={[{ label: data?.company.name ?? "Company" }]} />
          <div className="flex items-center gap-3">
            <ModelLogo company={data?.company.name ?? ""} size={46} />
            <div className="min-w-0 space-y-1">
              <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                {data?.company.name ?? "Company"}
              </h1>
              <p className="text-sm text-muted-foreground">Model family usage across the gateway.</p>
            </div>
          </div>
        </header>
        {loading && !data ? (
          <div className="space-y-4"><Skeleton className="h-8 w-48" /><Skeleton className="h-64 w-full rounded-xl" /></div>
        ) : null}
        {!data && error ? (
          <Card><CardContent className="space-y-3 py-6"><p role="alert" className="text-sm text-destructive">{error}</p><Link to="/data" className="text-sm underline">Back to Data</Link></CardContent></Card>
        ) : null}
        {data ? (
          <>
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat label="Tokens" value={formatCompact(data.summary.tokens)} hint={formatPercent(data.summary.tokenShare) + " of gateway"} />
              <Stat label="Requests" value={formatCompact(data.summary.requests)} hint={formatPercent(data.summary.requestShare) + " share"} />
              <Stat label="Cost" value={formatUsd(data.summary.cost)} hint={formatPercent(data.summary.costShare) + " share"} />
              <Stat label="Cost per 1M tokens" value={formatUsd(data.summary.costPer1MTokens)} />
              <Stat label="Cache ratio" value={formatPercent(data.summary.cacheRatio)} />
              <Stat label="Models" value={formatCompact(data.summary.models)} />
            </dl>
            <Card className="min-w-0 shadow-xs">
              <DataCardHeader
                title={`${data.company.name} Models`}
                description="Model usage and daily tokens across this company family."
              />
              <CardContent className="min-w-0 space-y-4">
                <UsageGraph series={data.graph.series} days={data.graph.days} />
                <ModelLeaderboard models={data.models} />
              </CardContent>
            </Card>
            <div className="grid min-w-0 gap-5 lg:grid-cols-2">
              <Card className="min-w-0 shadow-xs">
                <DataCardHeader
                  title="Cache Ratio"
                  description="Share of input tokens served from cache."
                />
                <CardContent><CacheRatioList models={data.models} /></CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs">
                <DataCardHeader
                  title="Token Cost"
                  description="Price per 1M tokens by model."
                />
                <CardContent><TokenCostList models={data.models} /></CardContent>
              </Card>
              <Card className="min-w-0 shadow-xs lg:col-span-2">
                <DataCardHeader
                  title="Session Cost"
                  description="Average cost and token use per session, lowest first."
                />
                <CardContent><SessionCostList models={data.models} /></CardContent>
              </Card>
            </div>
          </>
        ) : null}
      </div>
    </DataPageShell>
  );
}
