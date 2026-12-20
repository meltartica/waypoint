/**
 * Dashboard Errors widget: outcome rail plus per-status cards and the link to
 * the full Errors page.
 */
import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  OUTCOME_TONES,
  OutcomeRail,
  outcomeTotal,
  type OutcomeCategory,
} from "@/components/outcome-rail";
import type { OutcomePoint, OutcomeStatusRow } from "@/hooks/useApi";

function shareLabel(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return "0%";
  const pct = share * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

export function OutcomeGraph({
  series,
  statuses,
  unit,
  loading,
  error,
}: {
  series: OutcomePoint[];
  statuses: OutcomeStatusRow[];
  unit: "hour" | "day" | "month";
  loading?: boolean;
  error?: boolean;
}) {
  const total = useMemo(
    () => series.reduce((sum, point) => sum + outcomeTotal(point), 0),
    [series],
  );

  if (loading) return <Skeleton className="h-20 w-full rounded-lg" />;
  if (error) {
    return <p className="py-6 text-sm text-muted-foreground">Unable to load request outcomes.</p>;
  }
  if (total === 0 || series.length === 0) {
    return <p className="py-6 text-sm text-muted-foreground">No request outcomes in this period.</p>;
  }

  return (
    <div>
      <OutcomeRail series={series} unit={unit} />
      {statuses.length > 0 ? (
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {statuses.map((status) => (
            <div
              key={status.key}
              className="flex min-w-0 items-stretch gap-2 rounded-xl border bg-background/40 p-2.5"
            >
              <span
                aria-hidden
                className={`w-0.5 shrink-0 rounded-full ${OUTCOME_TONES[status.category as OutcomeCategory]}`}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-1">
                  <span className="text-base font-semibold leading-none tabular-nums">
                    {status.code}
                  </span>
                  <span className="shrink-0 text-[10px] capitalize text-muted-foreground">
                    {status.category}
                  </span>
                </div>
                <p className="mt-1 truncate text-xs text-muted-foreground">{status.label}</p>
                <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2 text-[11px] tabular-nums">
                  <span>
                    {status.count.toLocaleString()}{" "}
                    <span className="text-muted-foreground">
                      {status.count === 1 ? "request" : "requests"}
                    </span>
                  </span>
                  <span className="text-muted-foreground">{shareLabel(status.share)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        className="mt-2 w-full text-muted-foreground"
        render={<Link to="/errors" />}
      >
        Show more
        <ArrowRight className="size-3.5" />
      </Button>
    </div>
  );
}
