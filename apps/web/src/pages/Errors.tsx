import { useMemo, useState } from "react";
import { CircleAlert, RefreshCw } from "lucide-react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { ErrorsSkeleton } from "@/components/page-skeletons";
import { PageHeaderActions } from "@/components/page-header-actions";
import { RangeSelector } from "@/components/range-selector";
import { Section } from "@/components/section";
import { useOutcomeStats, type OutcomePoint, type UsageRange } from "@/hooks/useApi";

const CONFIG: ChartConfig = {
  succeeded: { label: "Succeeded", color: "#2f9e44" },
  failed: { label: "Failed", color: "#e03131" },
  rejected: { label: "Rejected", color: "#b0893e" },
  cancelled: { label: "Cancelled", color: "#868e96" },
};

const CATEGORIES = ["succeeded", "failed", "rejected", "cancelled"] as const;

const TONES: Record<(typeof CATEGORIES)[number], string> = {
  succeeded: "bg-emerald-500/60",
  failed: "bg-destructive/70",
  rejected: "bg-amber-500/70",
  cancelled: "bg-muted-foreground/40",
};

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

function bucketLabel(bucket: string, unit: "hour" | "day" | "month"): string {
  const date = new Date(bucket);
  if (unit === "hour") return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (unit === "month") return date.toLocaleDateString([], { month: "short", year: "2-digit" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function shareLabel(share: number): string {
  if (share <= 0) return "0%";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

function totalsOf(series: OutcomePoint[]) {
  return series.reduce(
    (totals, point) => ({
      succeeded: totals.succeeded + point.succeeded,
      failed: totals.failed + point.failed,
      rejected: totals.rejected + point.rejected,
      cancelled: totals.cancelled + point.cancelled,
    }),
    { succeeded: 0, failed: 0, rejected: 0, cancelled: 0 },
  );
}

export default function Errors() {
  const [range, setRange] = useState<UsageRange>("days");
  const { data, isLoading, isError, isFetching, refetch } = useOutcomeStats(range);
  const unit = data?.unit ?? "day";
  const chartData = useMemo(
    () => (data?.series ?? []).map((point) => ({ ...point, label: bucketLabel(point.bucket, unit) })),
    [data?.series, unit],
  );
  const totals = useMemo(() => totalsOf(data?.series ?? []), [data?.series]);

  return (
    <div className="w-full space-y-6">
      <PageHeaderActions>
        <div className="hidden items-center gap-2 sm:flex">
          <RangeSelector value={range} onChange={setRange} />
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label="Refresh errors"
          title="Refresh"
          onClick={() => void refetch()}
        >
          <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
        </Button>
      </PageHeaderActions>

      <Section>
        <div className="flex items-center gap-2 sm:hidden">
          <RangeSelector value={range} onChange={setRange} fullWidth />
        </div>

        {isError ? (
          <p className="px-1 py-8 text-sm text-muted-foreground">Unable to load request outcomes.</p>
        ) : isLoading ? (
          <ErrorsSkeleton />
        ) : (data?.total ?? 0) === 0 ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CircleAlert />
              </EmptyMedia>
              <EmptyTitle>No requests recorded in this period</EmptyTitle>
              <EmptyDescription>
                Outcome counts appear here once requests run through the gateway.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <div className="overflow-hidden rounded-xl border bg-card p-4 sm:p-5">
              <ChartContainer config={CONFIG} className="aspect-auto h-[240px] w-full">
                <BarChart data={chartData} margin={{ left: 4, right: 8, top: 4, bottom: 0 }}>
                  <CartesianGrid vertical={false} strokeDasharray="3 3" />
                  <XAxis
                    dataKey="label"
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                    minTickGap={24}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={44}
                    tickFormatter={(value: number) => compact(value)}
                  />
                  <ChartTooltip
                    cursor={false}
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const point = payload[0]?.payload as (typeof chartData)[number] | undefined;
                      if (!point) return null;
                      return (
                        <div className="rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md">
                          <p className="font-medium">{point.label}</p>
                          {CATEGORIES.map((category) => (
                            <p key={category} className="mt-1 flex items-center gap-2 tabular-nums">
                              <span
                                aria-hidden
                                className={`h-3 w-0.5 shrink-0 rounded-full ${TONES[category]}`}
                              />
                              <span className="capitalize text-muted-foreground">{category}</span>
                              <span className="ms-auto font-medium">{point[category]}</span>
                            </p>
                          ))}
                        </div>
                      );
                    }}
                  />
                  {CATEGORIES.map((category) => (
                    <Bar
                      key={category}
                      dataKey={category}
                      stackId="outcomes"
                      fill={CONFIG[category].color}
                      activeBar={false}
                    />
                  ))}
                </BarChart>
              </ChartContainer>

              <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-xs">
                {CATEGORIES.map((category) => (
                  <span key={category} className="inline-flex items-center gap-2">
                    <span
                      aria-hidden
                      className={`h-3 w-0.5 shrink-0 rounded-full ${TONES[category]}`}
                    />
                    <span className="capitalize text-muted-foreground">{category}</span>
                    <span className="font-medium tabular-nums">{totals[category].toLocaleString()}</span>
                  </span>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-3">
              {data?.statuses.map((status) => (
                <div
                  key={status.key}
                  className="flex min-w-0 items-stretch gap-2 rounded-xl border bg-card p-3 sm:gap-3 sm:p-4"
                >
                  <span
                    aria-hidden
                    className={`w-0.5 shrink-0 rounded-full ${TONES[status.category]}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-1 sm:gap-2">
                      <span className="text-lg font-semibold leading-none tabular-nums sm:text-2xl">
                        {status.code}
                      </span>
                      <span className="shrink-0 text-[10px] capitalize text-muted-foreground sm:text-[11px]">
                        {status.category}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground sm:text-sm">{status.label}</p>
                    <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums sm:mt-3 sm:text-xs">
                      <span>
                        {status.count.toLocaleString()}
                        <span className="text-muted-foreground">
                          {status.count === 1 ? " request" : " requests"}
                        </span>
                      </span>
                      <span className="shrink-0 text-muted-foreground">
                        {shareLabel(status.share)}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </Section>
    </div>
  );
}
