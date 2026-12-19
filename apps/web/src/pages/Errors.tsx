import { useMemo, useState } from "react";
import { CircleAlert } from "lucide-react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Card, CardContent } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { PageHeaderActions } from "@/components/page-header-actions";
import { RangeSelector } from "@/components/range-selector";
import { Section, SectionHeader } from "@/components/section";
import { useOutcomeStats, type OutcomePoint, type UsageRange } from "@/hooks/useApi";

const CONFIG: ChartConfig = {
  succeeded: { label: "Succeeded", color: "#2f9e44" },
  failed: { label: "Failed", color: "#e03131" },
  rejected: { label: "Rejected", color: "#b0893e" },
  cancelled: { label: "Cancelled", color: "#868e96" },
};

const CATEGORIES = ["succeeded", "failed", "rejected", "cancelled"] as const;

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
  const { data, isLoading, isError, isFetching } = useOutcomeStats(range);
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
      </PageHeaderActions>

      <Section>
        <SectionHeader
          title="Errors"
          description="Request outcomes by HTTP status for up to 30 days."
          actions={isFetching ? <Spinner className="size-4 text-muted-foreground" /> : null}
        />

        <div className="flex items-center gap-2 sm:hidden">
          <RangeSelector value={range} onChange={setRange} />
        </div>

        {isError ? (
          <p className="px-1 py-8 text-sm text-muted-foreground">Unable to load request outcomes.</p>
        ) : isLoading ? (
          <>
            <Skeleton className="h-[320px] w-full rounded-xl" />
            <Skeleton className="h-72 w-full rounded-xl" />
          </>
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
                                className="size-2 rounded-full"
                                style={{ backgroundColor: CONFIG[category].color }}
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
                      className="size-2 rounded-full"
                      style={{ backgroundColor: CONFIG[category].color }}
                    />
                    <span className="capitalize text-muted-foreground">{category}</span>
                    <span className="font-medium tabular-nums">{totals[category].toLocaleString()}</span>
                  </span>
                ))}
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border bg-card">
              <div className="grid grid-cols-[1fr_auto_auto] gap-4 border-b px-4 py-2.5 text-xs font-medium text-muted-foreground">
                <span>Status</span>
                <span className="w-20 text-end">Requests</span>
                <span className="w-16 text-end">Share</span>
              </div>
              <div className="divide-y divide-border">
                {data?.statuses.map((status) => (
                  <div
                    key={status.key}
                    className="grid grid-cols-[1fr_auto_auto] items-center gap-4 px-4 py-3 text-sm"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: CONFIG[status.category].color }}
                      />
                      <span className="truncate">
                        {status.code !== null ? (
                          <>
                            <span className="tabular-nums">{status.code}</span>{" "}
                            <span className="text-muted-foreground">{status.label}</span>
                          </>
                        ) : (
                          status.label
                        )}
                      </span>
                    </span>
                    <span className="w-20 text-end tabular-nums">{status.count.toLocaleString()}</span>
                    <span className="w-16 text-end tabular-nums text-muted-foreground">
                      {shareLabel(status.share)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </Section>
    </div>
  );
}
