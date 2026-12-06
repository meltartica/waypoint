/**
 * Usage over time: one chart, one metric at a time, a continuous axis.
 *
 * It was two cards side by side - "Cost" and "Tokens" - each a bar chart of the same range with no
 * y-axis labels, so neither could be read to a value, the pair said nothing about each other, and a
 * single bucket (the `total` range) drew one wide column labelled "Total" that looked broken.
 *
 * Three decisions replace that:
 *
 *  - **One metric at a time, switchable.** Two charts of the same data invited comparing bars across
 *    different scales; a segmented switch means the bars on screen always share one scale. The
 *    tooltip still reports BOTH numbers for the bucket under the cursor, so the other metric is one
 *    hover away rather than one card away.
 *  - **A filled axis.** Buckets with no traffic are inserted as zeros, so a gap in activity is a gap
 *    in the chart. Dropping them silently compressed time and made a quiet week look adjacent to a
 *    busy one.
 *  - **Y ticks that mean something.** Compact tokens (12K) or dollars ($0.004), four gridlines, and
 *    an x-axis labelled at the granularity of the range (hour, day, month).
 */
import { useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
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

type Metric = "tokens" | "cost";

const CONFIG: ChartConfig = {
  tokens: { label: "Tokens", color: "var(--chart-2)" },
  cost: { label: "Cost", color: "var(--primary)" },
};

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
  const [metric, setMetric] = useState<Metric>("tokens");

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

  return (
    <Card className="@container/card">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Usage over time</CardTitle>
            <CardDescription>
              {metric === "tokens" ? "Input + output tokens" : "Spend"} per {unit}
            </CardDescription>
          </div>
          <div className="flex shrink-0 rounded-lg border p-0.5" role="group" aria-label="Metric">
            {(["tokens", "cost"] as const).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setMetric(key)}
                aria-pressed={metric === key}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs capitalize transition-colors",
                  metric === key
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {key}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent className="px-2 pt-2 sm:px-6 sm:pt-4">
        {loading ? (
          <Skeleton className="h-[240px] w-full" />
        ) : data.length === 0 ? (
          <Empty className="h-[240px] w-full border">
            <EmptyHeader>
              <EmptyTitle>No usage recorded in this period.</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ChartContainer config={CONFIG} className="aspect-auto h-[240px] w-full">
            <BarChart data={data} margin={{ left: 4, right: 8, top: 4, bottom: 0 }}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                minTickGap={24}
                interval="preserveStartEnd"
              />
              {/* One axis for one metric: the labels say which unit is on screen. */}
              <YAxis
                tickLine={false}
                axisLine={false}
                width={44}
                tickFormatter={(value: number) =>
                  metric === "cost" ? `$${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}` : compact(value)
                }
              />
              <ChartTooltip
                // No translucent hover band: it washes the whole bucket and reads as a selection
                // that stays painted after a tap on a phone. The tooltip is the feedback.
                cursor={false}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const point = payload[0]?.payload as (typeof data)[number] | undefined;
                  if (!point) return null;
                  return (
                    <div className="rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md">
                      <p className="font-medium">{point.label}</p>
                      {/* Both numbers, whichever metric is drawn - the other one is a hover away. */}
                      <p className="mt-1 tabular-nums text-muted-foreground">
                        {compact(point.tokens)} tokens · ${point.cost.toFixed(4)}
                      </p>
                      <p className="tabular-nums text-muted-foreground">
                        {point.requests} request{point.requests === 1 ? "" : "s"}
                      </p>
                    </div>
                  );
                }}
              />
              {/* No default active-bar highlight: the tooltip already names the bucket. */}
              <Bar
                dataKey={metric}
                fill={metric === "cost" ? "var(--primary)" : "var(--chart-2)"}
                radius={[3, 3, 0, 0]}
                activeBar={false}
              />
            </BarChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
