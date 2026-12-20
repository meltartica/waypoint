/**
 * Outcome bars in the Request pulse rail design: full-height muted tracks,
 * stacked category fills and a custom hover tooltip (no chart library).
 */
import { useMemo, useState } from "react";
import type { OutcomePoint } from "@/hooks/useApi";
import { cn } from "@/lib/utils";

export const OUTCOME_CATEGORIES = ["succeeded", "failed", "rejected", "cancelled"] as const;
export type OutcomeCategory = (typeof OUTCOME_CATEGORIES)[number];

const COLORS: Record<OutcomeCategory, string> = {
  succeeded: "#2f9e44",
  failed: "#e03131",
  rejected: "#b0893e",
  cancelled: "#868e96",
};

export const OUTCOME_TONES: Record<OutcomeCategory, string> = {
  succeeded: "bg-emerald-500/60",
  failed: "bg-destructive/70",
  rejected: "bg-amber-500/70",
  cancelled: "bg-muted-foreground/40",
};

export function bucketLabel(bucket: string, unit: "hour" | "day" | "month"): string {
  const date = new Date(bucket);
  if (unit === "hour") return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (unit === "month") return date.toLocaleDateString([], { month: "short", year: "2-digit" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function outcomeTotal(point: OutcomePoint): number {
  return point.succeeded + point.failed + point.rejected + point.cancelled;
}

export function OutcomeRail({
  series,
  unit,
}: {
  series: OutcomePoint[];
  unit: "hour" | "day" | "month";
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const points = useMemo(
    () =>
      series.map((point) => ({
        ...point,
        label: bucketLabel(point.bucket, unit),
        total: outcomeTotal(point),
      })),
    [series, unit],
  );
  if (points.length === 0) return null;
  const peak = Math.max(1, ...points.map((point) => point.total));
  const active = hovered !== null ? points[hovered] : null;

  return (
    <div className="relative">
      {active ? (
        <div
          className="pointer-events-none absolute bottom-[calc(100%+8px)] z-30 w-max max-w-64 -translate-x-1/2 rounded-lg border bg-popover p-2.5 text-xs shadow-lg ring-1 ring-foreground/5"
          style={{
            left: `clamp(8rem, ${(((hovered ?? 0) + 0.5) / points.length) * 100}%, calc(100% - 8rem))`,
          }}
        >
          <p className="font-medium">{active.label}</p>
          {OUTCOME_CATEGORIES.map((category) => (
            <p key={category} className="mt-1 flex items-center gap-2 tabular-nums">
              <span
                aria-hidden
                className={`h-3 w-0.5 shrink-0 rounded-full ${OUTCOME_TONES[category]}`}
              />
              <span className="capitalize text-muted-foreground">{category}</span>
              <span className="ms-auto font-medium">{active[category]}</span>
            </p>
          ))}
        </div>
      ) : null}
      <div className="flex h-20 items-stretch gap-[3px]" onMouseLeave={() => setHovered(null)}>
        {points.map((point, index) => {
          const pct = point.total > 0 ? Math.max(6, Math.min(100, (point.total / peak) * 100)) : 0;
          const tip = `${point.label} · ${OUTCOME_CATEGORIES.map((category) => `${category} ${point[category]}`).join(" · ")}`;
          return (
            <div
              key={point.bucket}
              className={cn(
                "relative min-w-0 flex-1 cursor-default rounded-[2px] bg-muted",
                hovered === index && "ring-1 ring-foreground/30",
              )}
              aria-label={tip}
              onMouseEnter={() => setHovered(index)}
            >
              {point.total > 0 ? (
                <div
                  className="absolute inset-x-0 bottom-0 flex flex-col-reverse overflow-hidden rounded-[2px]"
                  style={{ height: `${pct}%` }}
                >
                  {OUTCOME_CATEGORIES.map((category) =>
                    point[category] > 0 ? (
                      <div
                        key={category}
                        className={cn(
                          "w-full shrink-0 transition-[filter] duration-150",
                          hovered === index && "brightness-110",
                        )}
                        style={{
                          height: `${(point[category] / point.total) * 100}%`,
                          background: COLORS[category],
                        }}
                      />
                    ) : null,
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
