/**
 * The request log's pulse: the newest 50 requests, tokens and cost on ONE normalized axis.
 *
 * Two units, one chart. Drawing them on separate axes (the first version) made the cost bars
 * invisible next to token counts three orders of magnitude larger, and the shared height kept a
 * mostly-empty band: one request that cost a cent towered over fifty that cost nothing, so the
 * chart read as a spike against nothing rather than as activity.
 *
 * So each series is normalized to ITS OWN maximum (0..1) and both are drawn against one scale. The
 * question this answers is shape - when was there work, of what kind - not magnitude, which is what
 * the list beside it and `/requests` are for. The tooltip reports the real values.
 *
 * The visual is deliberately a TEXTURE rather than a chart: a thin rail per request, edge to edge,
 * 40px tall, no axis, no grid, square tops. A plot with axes at this size invites reading values off
 * it, which is exactly what a normalized strip cannot support - the reference (OpenCode's console)
 * gets this right and the density is why fifty requests fit in the space four rows of list would take.
 *
 * Deliberately not the range aggregate above it: that chart answers "how did the week trend", this
 * one answers "what has just happened", and it always shows the newest fifty so the answer does not
 * change when the range selector does.
 */
import { Bar, BarChart, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import type { RequestRow } from "@/lib/request-row";

const CONFIG: ChartConfig = {
  tokens: { label: "Tokens", color: "var(--chart-2)" },
  cost: { label: "Cost", color: "var(--primary)" },
};

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function RequestPulse({ rows, loading }: { rows: RequestRow[]; loading: boolean }) {
  if (loading) return <Skeleton className="h-20 w-full" />;
  if (rows.length === 0) {
    return <p className="py-6 text-sm text-muted-foreground">No requests yet.</p>;
  }

  /*
   * Oldest first so time runs left to right; the API returns newest first. `index` is the x key
   * because fifty requests can share a minute, and a time key would stack them on one tick.
   */
  const raw = [...rows].reverse().map((row) => ({
    index: 0,
    tokens: row.inputTokens + row.outputTokens,
    cost: Number(row.cost.toFixed(6)),
    label: new Date(row.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    model: row.name ?? row.model,
  }));
  const peakTokens = Math.max(...raw.map((row) => row.tokens), 0) || 1;
  const peakCost = Math.max(...raw.map((row) => row.cost), 0) || 1;
  const data = raw.map((row, index) => ({
    ...row,
    index,
    // Per-series normalization: each bar is a share of its own peak, so both shapes are legible.
    tokens: row.tokens / peakTokens,
    cost: row.cost / peakCost,
    rawTokens: compact(raw[index]?.tokens ?? 0),
    rawCost: `$${(raw[index]?.cost ?? 0).toFixed(4)}`,
  }));

  return (
    /*
     * The track is a DOM element, not fifty `background` rects.
     *
     * Recharts' per-bar `background` is drawn at the CATEGORY width, so with a 3px bar and a 1px gap
     * the fifty rails met and merged into one translucent band across the strip - which read as a
     * hover box somebody had left on. One absolutely-positioned track behind the chart gives the same
     * "filled portion of a fixed grid" and cannot merge.
     */
    <div className="relative">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 top-0 rounded-sm bg-muted/50" />
      <ChartContainer config={CONFIG} className="relative aspect-auto h-10 w-full">
      <BarChart data={data} margin={{ left: 0, right: 0, top: 0, bottom: 0 }} barGap={1} barCategoryGap={1}>
        <XAxis dataKey="index" hide />
        <YAxis hide domain={[0, 1]} />
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) => {
            if (!active || !payload?.length) return null;
            const point = payload[0]?.payload as (typeof data)[number] | undefined;
            if (!point) return null;
            return (
              <div className="rounded-md border bg-popover px-2 py-1.5 text-xs shadow-md">
                <p className="font-medium">{point.label}</p>
                <p className="text-muted-foreground">{point.model}</p>
                <p className="mt-1 tabular-nums">
                  {point.rawTokens} tokens · {point.rawCost}
                </p>
              </div>
            );
          }}
        />
        {/*
          A rail behind each bar, the way the reference draws it: the remainder of the column stays
          visible so the strip reads as a fixed grid of ticks with a filled portion, not as bars
          floating at different heights.
        */}
        {/*
          `activeBar={false}`: Recharts highlights the hovered bar by default, which at this density
          paints a translucent slab over the strip and stays painted after a tap on a phone. The
          tooltip is the feedback here; the strip is a texture, not a set of targets.
        */}
        <Bar dataKey="tokens" fill="var(--chart-2)" radius={0} maxBarSize={3} activeBar={false} />
        <Bar dataKey="cost" fill="var(--primary)" radius={0} maxBarSize={3} activeBar={false} />
      </BarChart>
      </ChartContainer>
    </div>
  );
}
