import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

/**
 * Read-only usage aggregation over `requests`, which is the single source of
 * truth for gateway usage (the retired `token_logs` table was never written).
 *
 * `tokens` in totals is input + output only. Provider cache tokens are reported
 * separately and never folded into the headline number: OpenAI's prompt_tokens
 * already includes cached tokens while Anthropic's input_tokens excludes cache
 * reads, so summing them would double-count OpenAI and inflate the figure.
 */

export type Range = "hours" | "days" | "months" | "total";

const RANGE_SPEC: Record<Range, { unit: "hour" | "day" | "month"; sinceMs: number | null }> = {
  hours: { unit: "hour", sinceMs: 24 * 3600_000 },
  days: { unit: "day", sinceMs: 30 * 86_400_000 },
  months: { unit: "month", sinceMs: 365 * 86_400_000 },
  total: { unit: "month", sinceMs: null },
};

export const RANGES = Object.keys(RANGE_SPEC) as Range[];

export function isRange(value: unknown): value is Range {
  return typeof value === "string" && (RANGES as string[]).includes(value);
}

interface UsageAggregate {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
}

export interface SeriesPoint extends UsageAggregate {
  bucket: string;
}

export interface ModelRow extends UsageAggregate {
  model: string;
}

export interface UserRow extends UsageAggregate {
  id: string;
  user: string;
  email: string;
  lastUsed: string | null;
}

export interface AnalyticsPayload {
  range: Range;
  since: string;
  totals: { cost: number; requests: number; tokens: number; unpriced: number };
  series: SeriesPoint[];
  byModel: ModelRow[];
  byUser?: UserRow[];
}

/** Aggregates over the `requests` table alone. */
const AGGREGATE_COLUMNS = Prisma.raw(`
  count(*)::int AS requests,
  coalesce(sum(input_tokens), 0)::int AS input,
  coalesce(sum(cache_read_tokens), 0)::int AS "cacheRead",
  coalesce(sum(cache_write_tokens), 0)::int AS "cacheWrite",
  coalesce(sum(output_tokens), 0)::int AS output,
  coalesce(sum(cost), 0)::float8 AS cost
`);

/** Same shape, qualified for the users JOIN. */
const AGGREGATE_COLUMNS_JOINED = Prisma.raw(`
  count(r.id)::int AS requests,
  coalesce(sum(r.input_tokens), 0)::int AS input,
  coalesce(sum(r.cache_read_tokens), 0)::int AS "cacheRead",
  coalesce(sum(r.cache_write_tokens), 0)::int AS "cacheWrite",
  coalesce(sum(r.output_tokens), 0)::int AS output,
  coalesce(sum(r.cost), 0)::float8 AS cost
`);

function sinceFor(range: Range): Date {
  const { sinceMs } = RANGE_SPEC[range];
  return sinceMs === null ? new Date(0) : new Date(Date.now() - sinceMs);
}

function toAggregate(row: Partial<UsageAggregate> | undefined): UsageAggregate {
  return {
    requests: Number(row?.requests) || 0,
    input: Number(row?.input) || 0,
    cacheRead: Number(row?.cacheRead) || 0,
    cacheWrite: Number(row?.cacheWrite) || 0,
    output: Number(row?.output) || 0,
    cost: Number(row?.cost) || 0,
  };
}

export async function getAnalytics(opts: {
  userId: string;
  range: Range;
  includeUsers: boolean;
}): Promise<AnalyticsPayload> {
  const { userId, range, includeUsers } = opts;
  const since = sinceFor(range);
  const unit = RANGE_SPEC[range].unit;

  const totalsRows = await prisma.$queryRaw<(UsageAggregate & { unpriced: number })[]>`
    SELECT ${AGGREGATE_COLUMNS},
           count(*) FILTER (WHERE unpriced)::int AS unpriced
    FROM requests
    WHERE user_id = ${userId} AND timestamp >= ${since}
  `;
  const totalsAgg = toAggregate(totalsRows[0]);
  // Surfaced so a low Cost total is never silently wrong.
  const unpricedCount = Number(totalsRows[0]?.unpriced) || 0;

  // `total` collapses to one bucket; the bounded ranges get a real time series.
  let series: SeriesPoint[] = [{ bucket: "Total", ...totalsAgg }];
  if (range !== "total") {
    const rows = await prisma.$queryRaw<(UsageAggregate & { bucket: Date })[]>`
      SELECT date_trunc(${unit}, timestamp) AS bucket, ${AGGREGATE_COLUMNS}
      FROM requests
      WHERE user_id = ${userId} AND timestamp >= ${since}
      GROUP BY bucket
      ORDER BY bucket ASC
    `;
    series = rows.map((row) => ({
      ...toAggregate(row),
      bucket: new Date(row.bucket).toISOString(),
    }));
  }

  const modelRows = await prisma.$queryRaw<(UsageAggregate & { model: string })[]>`
    SELECT model, ${AGGREGATE_COLUMNS}
    FROM requests
    WHERE user_id = ${userId} AND timestamp >= ${since}
    GROUP BY model
    ORDER BY cost DESC
  `;

  const payload: AnalyticsPayload = {
    range,
    since: since.toISOString(),
    totals: {
      cost: totalsAgg.cost,
      requests: totalsAgg.requests,
      tokens: totalsAgg.input + totalsAgg.output,
      unpriced: unpricedCount,
    },
    series,
    byModel: modelRows.map((row) => ({ ...toAggregate(row), model: row.model })),
  };

  if (includeUsers) {
    const userRows = await prisma.$queryRaw<
      (UsageAggregate & { id: string; user: string; email: string; lastUsed: Date | null })[]
    >`
      SELECT u.id,
             coalesce(u.name, u.email) AS "user",
             u.email,
             ${AGGREGATE_COLUMNS_JOINED},
             max(r.timestamp) AS "lastUsed"
      FROM requests r
      JOIN users u ON u.id = r.user_id
      WHERE r.timestamp >= ${since}
      GROUP BY u.id, u.name, u.email
      ORDER BY cost DESC
    `;

    payload.byUser = userRows.map((row) => ({
      ...toAggregate(row),
      id: row.id,
      user: row.user,
      email: row.email,
      lastUsed: row.lastUsed ? new Date(row.lastUsed).toISOString() : null,
    }));
  }

  return payload;
}

export async function getRequestsPage(opts: {
  userId: string;
  range: Range;
  page: number;
  pageSize: number;
}): Promise<{
  items: {
    id: string;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cost: number;
    unpriced: boolean;
    latencyMs: number;
    status: string;
    timestamp: Date;
  }[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const { userId, range, page, pageSize } = opts;
  const since = sinceFor(range);
  const where = { userId, timestamp: { gte: since } };

  const [items, total] = await Promise.all([
    prisma.request.findMany({
      where,
      orderBy: { timestamp: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        provider: true,
        model: true,
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        cost: true,
        unpriced: true,
        latencyMs: true,
        status: true,
        timestamp: true,
      },
    }),
    prisma.request.count({ where }),
  ]);

  return { items, total, page, pageSize };
}
