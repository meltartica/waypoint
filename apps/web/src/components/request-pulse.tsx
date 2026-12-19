/**
 * The request log's pulse: the newest 50 requests as a rail chart.
 *
 * Each column is a full-height muted track with a foreground fill rising from the
 * bottom. Hovering shows one custom UI tooltip (no native browser title) with the
 * provider logo, model, provider, time, tokens and cost.
 */
import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { providerLogos, remoteLogo } from "@/lib/logos";
import { providerLabels, toUrlName } from "@/pages/Providers";
import { cn } from "@/lib/utils";
import type { RequestRow } from "@/lib/request-row";

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function RequestPulse({ rows, loading }: { rows: RequestRow[]; loading: boolean }) {
  const [hovered, setHovered] = useState<number | null>(null);

  if (loading) {
    const fills = [38, 62, 30, 74, 48, 66, 42, 80, 54, 70, 36, 76, 46, 84, 58, 68, 40, 78, 50, 72];
    return (
      <div className="flex h-20 items-stretch gap-[3px]" aria-label="Loading request graph">
        {Array.from({ length: 50 }).map((_, index) => (
          <div key={index} className="relative min-w-0 flex-1 overflow-hidden rounded-[2px] bg-muted">
            <Skeleton
              className="absolute inset-x-0 bottom-0 rounded-none"
              style={{ height: `${fills[index % fills.length]}%` }}
            />
          </div>
        ))}
      </div>
    );
  }
  if (rows.length === 0) {
    return <p className="py-6 text-sm text-muted-foreground">No requests yet.</p>;
  }

  const raw = [...rows].reverse().map((row) => {
    const urlName = toUrlName(row.provider);
    return {
      model: row.name ?? row.model,
      provider: providerLabels[urlName] ?? row.provider,
      logo: providerLogos[urlName] ?? remoteLogo(urlName),
      at: new Date(row.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      tokens: row.inputTokens + row.outputTokens,
      cost: row.cost,
    };
  });
  const peakTokens = Math.max(...raw.map((row) => row.tokens), 0) || 1;
  const peakCost = Math.max(...raw.map((row) => row.cost), 0) || 1;
  const active = hovered !== null ? raw[hovered] : null;

  return (
    <div className="relative">
      {active ? (
        <div
          className="pointer-events-none absolute bottom-[calc(100%+8px)] z-30 w-max max-w-64 -translate-x-1/2 rounded-lg border bg-popover p-2.5 text-xs shadow-lg ring-1 ring-foreground/5"
          style={{
            left: `clamp(7rem, ${(((hovered ?? 0) + 0.5) / raw.length) * 100}%, calc(100% - 7rem))`,
          }}
        >
          <div className="flex items-center gap-2.5">
            <img
              src={active.logo}
              alt=""
              className="size-5 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
            />
            <div className="min-w-0">
              <p className="truncate text-xs font-medium">{active.model}</p>
              <p className="truncate text-[11px] text-muted-foreground">{active.provider}</p>
            </div>
          </div>
          <p className="mt-2 flex flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums text-muted-foreground">
            <span>{active.at}</span>
            <span>·</span>
            <span>{compact(active.tokens)} tokens</span>
            <span>·</span>
            <span>${active.cost.toFixed(2)}</span>
          </p>
        </div>
      ) : null}
      <div className="flex h-20 items-stretch gap-[3px]" onMouseLeave={() => setHovered(null)}>
        {raw.map((row, index) => {
          const level = Math.max(row.tokens / peakTokens, row.cost / peakCost);
          const pct = Math.max(6, Math.min(100, level * 100));
          const tip = `${row.model} · ${row.provider} · ${row.at} · ${compact(row.tokens)} tokens · $${row.cost.toFixed(2)}`;
          return (
            <div
              key={index}
              className={cn(
                "relative min-w-0 flex-1 cursor-default rounded-[2px] bg-muted",
                hovered === index && "ring-1 ring-foreground/30",
              )}
              aria-label={tip}
              onMouseEnter={() => setHovered(index)}
            >
              <div
                className={cn(
                  "absolute inset-x-0 bottom-0 rounded-[2px] bg-muted-foreground/60 transition-colors",
                  hovered === index && "bg-primary",
                )}
                style={{ height: `${pct}%` }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
