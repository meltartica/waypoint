/**
 * Usage over time: tokens as bars and cost as a line on one dual-axis chart.
 *
 * Empty buckets are filled so gaps stay visible; the tooltip reports both
 * metrics and the request count for the hovered bucket.
 */
import { useMemo, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from "recharts";
import { ChartSkeleton } from "@/components/loading-skeletons";
import { Card, CardContent } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { cn } from "@/lib/utils";

/** The API's series point. `bucket` is an ISO timestamp, so it sorts and truncates cleanly. */
export interface UsagePoint {
  bucket: string;
  requests: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost: number;
}

const CONFIG: ChartConfig = {
  tokens: { label: "Tokens", color: "var(--chart-2)" },
  cost: { label: "Cost", color: "var(--primary)" },
};

// Right margin matches the card's px-3 inset; the cost axis fits `$` ticks and aligns their right edge with the selector.
export const USAGE_CHART_MARGIN = { left: 4, right: 12, top: 4, bottom: 0 };
export const COST_AXIS_WIDTH = 44;

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

/**
 * The next bucket, calendar-aware.
 *
 * Not a fixed number of milliseconds: months are 28 to 31 days, so stepping by an average drifts and
 * the loop stops before the last bucket (3 months of a 4-month span, measured). The API's buckets are
 * `date_trunc` results - the first of the month, midnight, the top of the hour - which is exactly what
 * advancing the calendar unit produces.
 */
function advance(date: Date, unit: "hour" | "day" | "month"): Date {
  const next = new Date(date);
  if (unit === "hour") next.setUTCHours(next.getUTCHours() + 1);
  else if (unit === "day") next.setUTCDate(next.getUTCDate() + 1);
  else next.setUTCMonth(next.getUTCMonth() + 1, 1);
  return next;
}

/**
 * Insert the buckets the API left out.
 *
 * `GROUP BY` returns only buckets with rows, which turns a quiet stretch into two adjacent bars. The
 * client is the only side that knows the axis it is about to draw, so it fills the gaps.
 */
export function fillBuckets(series: UsagePoint[], unit: "hour" | "day" | "month"): UsagePoint[] {
  if (series.length < 2) return series;

  const byTime = new Map(series.map((point) => [new Date(point.bucket).getTime(), point]));
  const first = new Date(Math.min(...byTime.keys()));
  const last = Math.max(...byTime.keys());

  const filled: UsagePoint[] = [];
  for (let cursor = first; cursor.getTime() <= last; cursor = advance(cursor, unit)) {
    filled.push(
      byTime.get(cursor.getTime()) ?? {
        bucket: cursor.toISOString(),
        requests: 0,
        input: 0,
        output: 0,
        cost: 0,
      },
    );
  }
  return filled;
}

function label(bucket: string, unit: "hour" | "day" | "month"): string {
  const date = new Date(bucket);
  if (unit === "hour") return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (unit === "month") return date.toLocaleDateString([], { month: "short", year: "2-digit" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function UsageOverTime({
  series,
  loading,
  unit,
}: {
  series: UsagePoint[];
  loading: boolean;
  /** Granularity of the range, from the API's own unit - never re-derived from dates here. */
  unit: "hour" | "day" | "month";
}) {
  const data = useMemo(
    () =>
      fillBuckets(series, unit).map((point) => ({
        label: label(point.bucket, unit),
        tokens: point.input + point.output,
        cost: Number(point.cost.toFixed(6)),
        requests: point.requests,
      })),
    [series, unit],
  );
  const [seriesView, setSeriesView] = useState<"all" | "tokens" | "cost">("all");
  const showTokens = seriesView === "all" || seriesView === "tokens";
  const showCost = seriesView === "all" || seriesView === "cost";
  const dual = seriesView === "all";

  return (
    <Card className="@container/card py-0">
      <CardContent className="px-0 pt-3 pb-2">
        {loading ? (
          <ChartSkeleton />
        ) : data.length === 0 ? (
          <Empty className="h-[240px] w-full border">
            <EmptyHeader>
              <EmptyTitle>No usage recorded in this period.</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 px-3">
              <p className="text-xs text-muted-foreground">
                Input + output tokens per {unit}
              </p>
              <div
                role="group"
                aria-label="Series"
                className="flex shrink-0 rounded-lg border p-0.5"
              >
                {(["all", "tokens", "cost"] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSeriesView(key)}
                    aria-pressed={seriesView === key}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs capitalize transition-colors",
                      seriesView === key
                        ? "bg-secondary text-secondary-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {key}
                  </button>
                ))}
              </div>
            </div>
            <div className="mb-4 flex items-center justify-end gap-4 px-3 text-[11px] text-muted-foreground">
              {showTokens ? (
                <span className="flex items-center gap-1.5">
                  <span aria-hidden className="size-2 rounded-full bg-[var(--chart-2)]" />
                  Tokens
                </span>
              ) : null}
              {showCost ? (
                <span className="flex items-center gap-1.5">
                  <span aria-hidden className="size-2 rounded-full bg-[var(--primary)]" />
                  Cost
                </span>
              ) : null}
            </div>
            <ChartContainer config={CONFIG} className="aspect-auto h-[240px] w-full">
              <ComposedChart data={data} margin={USAGE_CHART_MARGIN}>
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  minTickGap={24}
                  interval="preserveStartEnd"
                />
                {showTokens ? (
                  <YAxis
                    yAxisId="tokens"
                    tickLine={false}
                    axisLine={false}
                    width={44}
                    tickFormatter={(value: number) => compact(value)}
                  />
                ) : null}
                {showCost ? (
                  <YAxis
                    yAxisId="cost"
                    orientation={dual ? "right" : "left"}
                    tickLine={false}
                    axisLine={false}
                    width={COST_AXIS_WIDTH}
                    tickFormatter={(value: number) => `$${value.toFixed(2)}`}
                  />
                ) : null}
                <ChartTooltip
                  cursor={false}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const point = payload[0]?.payload as (typeof data)[number] | undefined;
                    if (!point) return null;
                    return (
                      <div className="rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md">
                        <p className="font-medium">{point.label}</p>
                        {showTokens ? (
                          <p className="mt-1 tabular-nums text-muted-foreground">
                            {compact(point.tokens)} tokens
                          </p>
                        ) : null}
                        {showCost ? (
                          <p className="tabular-nums text-muted-foreground">
                            ${point.cost.toFixed(2)}
                          </p>
                        ) : null}
                        <p className="tabular-nums text-muted-foreground">
                          {point.requests} request{point.requests === 1 ? "" : "s"}
                        </p>
                      </div>
                    );
                  }}
                />
                {showTokens ? (
                  <Bar
                    yAxisId="tokens"
                    dataKey="tokens"
                    fill="var(--chart-2)"
                    radius={[3, 3, 0, 0]}
                    activeBar={false}
                  />
                ) : null}
                {showCost ? (
                  <Line
                    yAxisId="cost"
                    dataKey="cost"
                    type="monotone"
                    stroke="var(--primary)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                ) : null}
              </ComposedChart>
            </ChartContainer>
          </>
        )}
      </CardContent>
    </Card>
  );
}
