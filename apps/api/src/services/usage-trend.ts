/**
 * Daily token usage over the last 14 days for the console Models and Provider
 * pages. Aggregated gateway-wide with no user-identifying fields, optionally
 * narrowed to one provider and/or one model id.
 */
import { prisma } from "./prisma.js";

export const USAGE_TREND_DAYS = 14;

type TrendRow = {
  day: Date;
  requests: number;
  tokens: number;
  cost: number;
};

export interface UsageTrendPoint {
  date: string;
  requests: number;
  tokens: number;
  cost: number;
}

export interface UsageTrendPayload {
  windowDays: number;
  provider: string | null;
  model: string | null;
  series: UsageTrendPoint[];
}

const n = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);

function utcDayStart(value: number): Date {
  const date = new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function isoDay(value: Date): string {
  return new Date(value).toISOString().slice(0, 10);
}

/** Fills every UTC day in the window so the bar graph shows real gaps as zero. */
export function fillUsageTrend(
  rows: TrendRow[],
  now = Date.now(),
  days = USAGE_TREND_DAYS,
): UsageTrendPoint[] {
  const byDay = new Map<string, TrendRow>();
  for (const row of rows) byDay.set(isoDay(row.day), row);
  const end = utcDayStart(now);
  const series: UsageTrendPoint[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(end);
    day.setUTCDate(end.getUTCDate() - offset);
    const date = isoDay(day);
    const row = byDay.get(date);
    series.push({
      date,
      requests: n(row?.requests),
      tokens: n(row?.tokens),
      cost: n(row?.cost),
    });
  }
  return series;
}

export async function getUsageTrend(opts: {
  provider?: string;
  model?: string;
  now?: number;
  days?: number;
} = {}): Promise<UsageTrendPayload> {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? USAGE_TREND_DAYS;
  const provider = opts.provider?.trim() || null;
  const model = opts.model?.trim() || null;
  const end = utcDayStart(now);
  const since = new Date(end);
  since.setUTCDate(end.getUTCDate() - (days - 1));

  const rows = await prisma.$queryRaw<TrendRow[]>`
    SELECT date_trunc('day', timestamp) AS day, count(*)::int AS requests,
      coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens,
      coalesce(sum(cost), 0)::float8 AS cost
    FROM requests
    WHERE timestamp >= ${since}
      AND (${provider}::text IS NULL OR provider = ${provider})
      AND (${model}::text IS NULL OR model = ${model})
    GROUP BY day
    ORDER BY day
  `;

  return {
    windowDays: days,
    provider,
    model,
    series: fillUsageTrend(rows, now, days),
  };
}
