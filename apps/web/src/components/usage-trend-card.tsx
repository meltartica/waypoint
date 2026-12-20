/**
 * Usage-over-time bar card for the console Models and Provider pages, plus the
 * public company/model detail pages. Reuses the custom stacked bar graph.
 */
import { useMemo } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartSkeleton } from "@/components/loading-skeletons";
import { DataCardHeader } from "@/components/data-card-header";
import { UsageGraph, type GraphDay, type GraphSeries } from "@/components/usage-graph";
import { useUsageTrend } from "@/hooks/useApi";
import { cn } from "@/lib/utils";

export function UsageTrendCard({
  provider,
  model,
  title = "Usage over time",
  description = "Daily token usage across the last 14 days.",
  seriesName = "Tokens",
  compact = false,
  className,
}: {
  provider?: string;
  model?: string;
  title?: string;
  description?: string;
  seriesName?: string;
  compact?: boolean;
  className?: string;
}) {
  const { data, isLoading, isError } = useUsageTrend({ provider, model });

  const graph = useMemo<{ series: GraphSeries[]; days: GraphDay[]; hasUsage: boolean }>(() => {
    const points = data?.series ?? [];
    return {
      series: [{ slug: "tokens", name: seriesName }],
      days: points.map((point) => ({
        date: point.date,
        totalTokens: point.tokens,
        values: { tokens: point.tokens },
        otherTokens: 0,
      })),
      hasUsage: points.some((point) => point.tokens > 0),
    };
  }, [data, seriesName]);

  return (
    <Card className={cn("min-w-0", className)}>
      <DataCardHeader
        title={title}
        description={description}
        className={compact ? "pb-1" : undefined}
      />
      <CardContent className="min-w-0">
        {isLoading ? (
          compact ? <Skeleton className="h-[180px] w-full rounded-lg" /> : <ChartSkeleton />
        ) : isError ? (
          <p role="alert" className="py-8 text-center text-sm text-muted-foreground">
            Unable to load usage over time.
          </p>
        ) : !graph.hasUsage ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No usage recorded in the last {data?.windowDays ?? 14} days.
          </p>
        ) : (
          <UsageGraph series={graph.series} days={graph.days} compact={compact} />
        )}
      </CardContent>
    </Card>
  );
}
