/**
 * Compact outcome chart for the dashboard Errors widget.
 *
 * One stacked bar per bucket, with a legend carrying the period totals and a
 * link to the full Errors page.
 */
import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import type { OutcomePoint } from "@/hooks/useApi";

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

export function OutcomeGraph({
  series,
  unit,
  total,
  loading,
  error,
}: {
  series: OutcomePoint[];
  unit: "hour" | "day" | "month";
  total: number;
  loading?: boolean;
  error?: boolean;
}) {
  const chartData = useMemo(
    () => series.map((point) => ({ ...point, label: bucketLabel(point.bucket, unit) })),
    [series, unit],
  );
  const totals = useMemo(() => totalsOf(series), [series]);

  if (loading) return <Skeleton className="h-[210px] w-full rounded-xl" />;
  if (error) {
    return <p className="py-6 text-sm text-muted-foreground">Unable to load request outcomes.</p>;
  }
  if (total === 0 || chartData.length === 0) {
    return <p className="py-6 text-sm text-muted-foreground">No request outcomes in this period.</p>;
  }

  return (
    <div>
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <span className="text-xs text-muted-foreground">Total outcomes</span>
        <span className="text-xl font-semibold tabular-nums">{total.toLocaleString()}</span>
      </div>
      <ChartContainer config={CONFIG} className="aspect-auto h-[140px] w-full">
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
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
        {CATEGORIES.map((category) => (
          <span key={category} className="inline-flex items-center gap-1.5">
            <span aria-hidden className={`h-3 w-0.5 shrink-0 rounded-full ${TONES[category]}`} />
            <span className="capitalize text-muted-foreground">{category}</span>
            <span className="font-medium tabular-nums">{totals[category].toLocaleString()}</span>
          </span>
        ))}
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="mt-2 w-full text-muted-foreground"
        render={<Link to="/errors" />}
      >
        View errors
        <ArrowRight className="size-3.5" />
      </Button>
    </div>
  );
}
