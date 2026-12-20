import { useState } from "react";
import { CircleAlert, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { ErrorsSkeleton } from "@/components/page-skeletons";
import { PageHeaderActions } from "@/components/page-header-actions";
import { RangeSelector } from "@/components/range-selector";
import { Section } from "@/components/section";
import { OUTCOME_TONES as TONES, OutcomeRail } from "@/components/outcome-rail";
import { useOutcomeStats, type UsageRange } from "@/hooks/useApi";

function shareLabel(share: number): string {
  if (share <= 0) return "0%";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

export default function Errors() {
  const [range, setRange] = useState<UsageRange>("days");
  const { data, isLoading, isError, isFetching, refetch } = useOutcomeStats(range);
  const unit = data?.unit ?? "day";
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
            <div className="min-w-0 rounded-xl border bg-card p-3 sm:p-4">
              <OutcomeRail series={data?.series ?? []} unit={unit} />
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
