/**
 * Custom stacked daily bar graph for the public data pages.
 *
 * Built from responsive DOM columns instead of Recharts so the interaction can
 * be its own: staggered rise-in animation, a spotlight on the hovered column
 * with sibling columns dimmed, a clamped hover card that pins on click, and
 * arrow-key column navigation.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Pin } from "lucide-react";
import {
  formatCompact,
  formatDateLong,
  formatDateTick,
  formatPercent,
} from "@/lib/data-format";

export interface GraphSeries {
  slug: string;
  name: string;
  company?: string;
  companySlug?: string;
}

export interface GraphDay {
  date: string;
  totalTokens: number;
  values: Record<string, number>;
  otherTokens: number;
  companyValues?: Record<string, number>;
  otherCompanyTokens?: number;
}

export const DATA_PALETTE = [
  "#d946ef",
  "#8b5cf6",
  "#60a5fa",
  "#22d3ee",
  "#34d399",
  "#fbbf24",
  "#fb923c",
];
export const DATA_OTHER_COLOR = "#52525b";

/** Rounded axis ceiling with 4-6 grid ticks that cover the tallest day. */
export function axisScale(maxValue: number): { max: number; ticks: number[] } {
  const safe = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 1;
  const rawStep = safe / 4;
  const power = 10 ** Math.floor(Math.log10(rawStep));
  const fraction = rawStep / power;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  const step = niceFraction * power;
  const max = Math.ceil(safe / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step / 2; value += step) ticks.push(value);
  return { max, ticks };
}

interface Entry {
  key: string;
  name: string;
  color: string;
}

interface PointRow {
  key: string;
  name: string;
  color: string;
  value: number;
}

interface Point {
  date: string;
  label: string;
  total: number;
  rows: PointRow[];
  other: number;
}

function pointSummary(point: Point, percentages = false): string {
  const total = point.total || 1;
  const rows = point.rows
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value)
    .map((row) =>
      percentages
        ? `${row.name} ${row.value.toFixed(1)}%`
        : `${row.name} ${formatCompact(row.value)} tokens (${formatPercent(row.value / total)})`,
    );
  if (point.other > 0) {
    rows.push(
      percentages
        ? `Other ${point.other.toFixed(1)}%`
        : `Other ${formatCompact(point.other)} tokens (${formatPercent(point.other / total)})`,
    );
  }
  return rows.length === 0 ? "no token usage" : rows.join(", ");
}

export function UsageGraph({
  series,
  days,
  kind = "model",
  compact = false,
}: {
  series: GraphSeries[];
  days: GraphDay[];
  kind?: "model" | "company";
  compact?: boolean;
}) {
  const useCompanies = kind === "company";
  const entries = useMemo<Entry[]>(
    () =>
      series.map((row, index) => {
        const key = useCompanies ? (row.companySlug ?? row.slug) : row.slug;
        const name = useCompanies ? (row.company ?? row.name) : row.name;
        return { key, name, color: DATA_PALETTE[index % DATA_PALETTE.length] };
      }),
    [series, useCompanies],
  );

  const points = useMemo<Point[]>(
    () =>
      days.map((day) => {
        const source = useCompanies ? (day.companyValues ?? {}) : day.values;
        const other = useCompanies ? (day.otherCompanyTokens ?? 0) : day.otherTokens;
        const rawRows = entries.map((entry) => ({
          key: entry.key,
          name: entry.name,
          color: entry.color,
          value: source[entry.key] ?? 0,
        }));
        if (useCompanies) {
          const rawTotal = rawRows.reduce((sum, row) => sum + row.value, 0) + other;
          const denom = rawTotal > 0 ? rawTotal : 1;
          return {
            date: day.date,
            label: formatDateTick(day.date),
            total: rawTotal > 0 ? 100 : 0,
            rows: rawRows.map((row) => ({
              ...row,
              value: rawTotal > 0 ? (row.value / denom) * 100 : 0,
            })),
            other: rawTotal > 0 ? (other / denom) * 100 : 0,
          };
        }
        const rows = rawRows;
        const total = rows.reduce((sum, row) => sum + row.value, 0) + other;
        return {
          date: day.date,
          label: formatDateTick(day.date),
          total: total > 0 ? total : Math.max(0, day.totalTokens || 0),
          rows,
          other,
        };
      }),
    [days, entries, useCompanies],
  );

  const { max: axisMax, ticks } = useMemo(
    () =>
      useCompanies
        ? { max: 100, ticks: [0, 25, 50, 75, 100] }
        : axisScale(Math.max(0, ...points.map((point) => point.total))),
    [points, useCompanies],
  );

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pinnedIndex, setPinnedIndex] = useState<number | null>(null);
  const [animationId, setAnimationId] = useState(0);
  const previous = useRef({ days, series });
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (previous.current.days !== days || previous.current.series !== series) {
      previous.current = { days, series };
      setHoveredIndex(null);
      setPinnedIndex(null);
      setAnimationId((value) => value + 1);
    }
  }, [days, series]);

  if (days.length === 0 || series.length === 0) {
    return <p className="py-6 text-center text-sm text-muted-foreground">No request data yet.</p>;
  }

  const pinned = pinnedIndex != null && points[pinnedIndex] ? pinnedIndex : null;
  const tooltipIndex = hoveredIndex ?? pinned;
  const activePoint = tooltipIndex != null ? points[tooltipIndex] : null;
  const highlightIndex = hoveredIndex;
  const activeRows = activePoint
    ? [
        ...activePoint.rows.filter((row) => row.value > 0),
        ...(activePoint.other > 0
          ? [{ key: "__other", name: "Other", color: DATA_OTHER_COLOR, value: activePoint.other }]
          : []),
      ].sort((a, b) => b.value - a.value)
    : [];
  const activeTotal = activePoint?.total || 0;
  const activeLeft = tooltipIndex != null && points.length > 0
    ? ((tooltipIndex + 0.5) / points.length) * 100
    : 0;
  const hideMobileTick = (index: number) => days.length > 8 && index % 2 === 1;

  const focusColumn = (index: number) => buttonsRef.current[index]?.focus();

  return (
    <div className="min-w-0">
      <div
        className="relative select-none"
        role="group"
        aria-label={useCompanies ? "Daily token usage by model company" : "Daily token usage by model"}
        onMouseLeave={() => setHoveredIndex(null)}
      >
        <div className={`relative ml-11 sm:ml-12 ${compact ? "h-[164px] sm:h-[180px]" : "h-[228px] sm:h-[244px]"}`}>
          <div className="pointer-events-none absolute inset-0" aria-hidden>
            {ticks.map((tick) => (
              <div
                key={tick}
                className="absolute inset-x-0"
                style={{ bottom: `${axisMax > 0 ? (tick / axisMax) * 100 : 0}%` }}
              >
                <span className="absolute right-full top-0 mr-2 w-8 -translate-y-1/2 text-right text-[11px] leading-none tabular-nums text-muted-foreground">
                  {useCompanies ? `${Math.round(tick)}%` : formatCompact(tick)}
                </span>
                <span className="absolute inset-x-0 border-t border-dashed border-border/50" />
              </div>
            ))}
          </div>

          <div className="absolute inset-0 flex items-end gap-[2px] sm:gap-1.5">
            {points.map((point, index) => {
              const active = highlightIndex === index;
              const dimmed = highlightIndex != null && !active;
              const stackHeight = axisMax > 0 ? Math.min(100, (point.total / axisMax) * 100) : 0;
              return (
                <button
                  key={`${point.date}-${index}`}
                  ref={(node) => {
                    buttonsRef.current[index] = node;
                  }}
                  type="button"
                  className="group relative flex h-full min-w-0 flex-1 items-end justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                  aria-label={`${formatDateLong(point.date)}: ${
                    useCompanies
                      ? `${point.total > 0 ? "100%" : "0%"} market share.`
                      : `${formatCompact(point.total)} total tokens.`
                  } ${pointSummary(point, useCompanies)}`}
                  aria-pressed={pinned === index}
                  onMouseEnter={() => setHoveredIndex(index)}
                  onFocus={() => setHoveredIndex(index)}
                  onBlur={() => setHoveredIndex((current) => (current === index ? null : current))}
                  onClick={() => {
                    if (pinned === index) {
                      setPinnedIndex(null);
                      setHoveredIndex(index);
                    } else {
                      setPinnedIndex(index);
                      setHoveredIndex(null);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      focusColumn((index + 1) % points.length);
                    } else if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      focusColumn((index - 1 + points.length) % points.length);
                    } else if (event.key === "Home") {
                      event.preventDefault();
                      focusColumn(0);
                    } else if (event.key === "End") {
                      event.preventDefault();
                      focusColumn(points.length - 1);
                    } else if (event.key === "Escape") {
                      setPinnedIndex(null);
                      setHoveredIndex(null);
                    }
                  }}
                >
                  <span
                    className={`pointer-events-none absolute inset-x-0 bottom-0 top-0 rounded-md transition-opacity duration-200 ${active ? "usage-spotlight opacity-100" : "opacity-0"}`}
                    aria-hidden
                  />
                  <span
                    key={`${animationId}-${point.date}`}
                    className={`usage-bar-rise relative flex w-[68%] min-w-[3px] max-w-7 flex-col-reverse overflow-hidden rounded-t-[3px] transition-[opacity,filter] duration-200 ${
                      dimmed ? "opacity-30 saturate-50" : ""
                    } ${active ? "usage-bar-active" : ""}`}
                    style={{
                      height: `${point.total > 0 ? Math.max(stackHeight, 1.5) : 0}%`,
                      animationDelay: `${index * 26}ms`,
                    }}
                  >
                    {entries.map((entry) => {
                      const row = point.rows.find((item) => item.key === entry.key);
                      const value = row?.value ?? 0;
                      if (value <= 0 || point.total <= 0) return null;
                      return (
                        <span
                          key={entry.key}
                          className="usage-segment block w-full shrink-0"
                          style={{
                            height: `${(value / point.total) * 100}%`,
                            background: entry.color,
                          }}
                        />
                      );
                    })}
                    {point.other > 0 && point.total > 0 ? (
                      <span
                        className="usage-segment block w-full shrink-0"
                        style={{
                          height: `${(point.other / point.total) * 100}%`,
                          background: DATA_OTHER_COLOR,
                        }}
                      />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>

          {activePoint ? (
            <div
              key={activePoint.date}
              role="status"
              aria-live="polite"
              className="usage-tip pointer-events-none absolute top-1 z-20 rounded-lg border bg-popover p-3 text-xs shadow-lg"
              style={{
                width: "min(16.25rem, 100%)",
                left: `clamp(0px, calc(${activeLeft}% - 8.125rem), calc(100% - 16.25rem))`,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">
                  {formatDateLong(activePoint.date)}
                </p>
                {pinned != null && pinned === tooltipIndex ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-primary">
                    <Pin className="size-3" /> Pinned
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-sm font-semibold tabular-nums">
                {useCompanies ? (activeTotal > 0 ? "100%" : "0%") : formatCompact(activeTotal)}{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  {useCompanies ? "of this day's tokens" : "total tokens"}
                </span>
              </p>
              {activeRows.length === 0 ? (
                <p className="mt-2 text-muted-foreground">No token usage recorded.</p>
              ) : (
                <ul className="mt-2 space-y-1">
                  {activeRows.map((row) => {
                    const share = useCompanies
                      ? row.value / 100
                      : row.value / (activeTotal || 1);
                    return (
                      <li key={row.key} className="flex items-center gap-2 tabular-nums">
                        <span className="size-2 shrink-0 rounded-sm" style={{ background: row.color }} />
                        <span className="min-w-0 flex-1 truncate" title={row.name}>{row.name}</span>
                        <span className={useCompanies ? "shrink-0 font-medium" : "text-muted-foreground"}>
                          {formatPercent(share)}
                        </span>
                        {!useCompanies ? (
                          <span className="w-12 shrink-0 text-right font-medium">
                            {formatCompact(row.value)}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}
        </div>

        <div className="mt-2 ml-11 flex gap-[2px] sm:ml-12 sm:gap-1.5" aria-hidden>
          {points.map((point, index) => (
            <span key={point.date} className="min-w-0 flex-1 text-center">
              <span
                className={`text-[11px] leading-none tabular-nums transition-colors ${
                  highlightIndex === index ? "font-medium text-foreground" : "text-muted-foreground"
                } ${hideMobileTick(index) ? "hidden sm:inline" : ""}`}
              >
                {point.label}
              </span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
