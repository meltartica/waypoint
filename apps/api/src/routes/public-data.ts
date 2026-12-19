/**
 * Public GET /data (proxied as /api/data): aggregate gateway analytics for the
 * public Data page. No authentication and no user-identifying fields leave the
 * server; only aggregate model, provider, location and usage figures.
 */
import { Hono } from "hono";
import { prisma } from "../services/prisma.js";

export const publicDataRoutes = new Hono();

const WINDOW_DAYS = 30;
// Session boundaries use a 30-minute inactivity gap in SQL below.

type SummaryRow = {
  requests: number;
  inputtokens: number;
  outputtokens: number;
  cachereadtokens: number;
  cachewritetokens: number;
  cost: number;
  unpricedrequests: number;
};

type ModelRow = {
  provider: string;
  model: string;
  requests: number;
  tokens: number;
  cost: number;
  avglatencyms: number | null;
  medianttftms: number | null;
  tokenspersecond: number | null;
};

function number(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function parseLocation(location: string | null | undefined): string {
  const value = location?.trim();
  if (!value) return "Unknown";
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.length > 1 ? `${parts[parts.length - 1]}` : (parts[0] ?? "Unknown");
}

export function buildWeeklyRetention(
  activeRows: { user_id: string; week: Date }[],
  weeks = 8,
  now = Date.now(),
) {
  const byWeek = new Map<number, Set<string>>();
  for (const row of activeRows) {
    const start = startOfWeek(new Date(row.week).getTime());
    const set = byWeek.get(start) ?? new Set();
    set.add(row.user_id);
    byWeek.set(start, set);
  }
  const currentWeek = startOfWeek(now);
  const cohorts = Array.from({ length: weeks }, (_, index) => {
    const weekStart = currentWeek - (weeks - 1 - index) * 7 * 86400_000;
    const prevStart = weekStart - 7 * 86400_000;
    const active = byWeek.get(weekStart) ?? new Set<string>();
    const previous = byWeek.get(prevStart) ?? new Set<string>();
    let retained = 0;
    for (const id of active) if (previous.has(id)) retained += 1;
    return {
      weekStart: new Date(weekStart).toISOString(),
      activeUsers: active.size,
      retainedUsers: retained,
      retentionRate: previous.size > 0 ? retained / previous.size : 0,
    };
  });
  const measurable = cohorts.filter((cohort) => cohort.activeUsers > 0);
  const averageRetention =
    measurable.length > 0
      ? measurable.reduce((sum, cohort) => sum + cohort.retentionRate, 0) / measurable.length
      : 0;
  return { cohorts, averageRetention };
}

function startOfWeek(ms: number): number {
  const date = new Date(ms);
  const day = date.getUTCDay() || 7;
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return start - (day - 1) * 86400_000;
}

publicDataRoutes.get("/data", async () => {
  const now = Date.now();
  const since = new Date(now - WINDOW_DAYS * 86400_000);

  const [summaryRows, modelRows, speedRows, providerRows, locationRows, sessionRows, activeRows] =
    await Promise.all([
      prisma.$queryRaw<SummaryRow[]>`
        SELECT count(*)::int AS requests,
               coalesce(sum(input_tokens), 0)::int AS inputTokens,
               coalesce(sum(output_tokens), 0)::int AS outputTokens,
               coalesce(sum(cache_read_tokens), 0)::int AS cacheReadTokens,
               coalesce(sum(cache_write_tokens), 0)::int AS cacheWriteTokens,
               coalesce(sum(cost), 0)::float8 AS cost,
               count(*) FILTER (WHERE unpriced)::int AS unpricedRequests
        FROM requests WHERE timestamp >= ${since}
      `,
      prisma.$queryRaw<ModelRow[]>`
        SELECT provider, model, count(*)::int AS requests,
               coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens,
               coalesce(sum(cost), 0)::float8 AS cost,
               avg(latency_ms)::float8 AS avgLatencyMs,
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms))::float8 AS medianTtftMs,
               avg(CASE WHEN output_tokens > 0 AND latency_ms > 0
                        THEN output_tokens / (latency_ms / 1000.0) END)::float8 AS tokensPerSecond
        FROM requests WHERE timestamp >= ${since}
        GROUP BY provider, model ORDER BY requests DESC LIMIT 12
      `,
      prisma.$queryRaw<ModelRow[]>`
        SELECT provider, model, count(*)::int AS requests,
               coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens,
               coalesce(sum(cost), 0)::float8 AS cost,
               avg(latency_ms)::float8 AS avgLatencyMs,
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms))::float8 AS medianTtftMs,
               avg(CASE WHEN output_tokens > 0 AND latency_ms > 0
                        THEN output_tokens / (latency_ms / 1000.0) END)::float8 AS tokensPerSecond
        FROM requests WHERE timestamp >= ${since} AND output_tokens > 0 AND latency_ms > 0
        GROUP BY provider, model
        HAVING count(*) >= 1
        ORDER BY tokensPerSecond DESC NULLS LAST LIMIT 10
      `,
      prisma.$queryRaw<
        { provider: string; requests: number; tokens: number; cost: number }[]
      >`
        SELECT provider, count(*)::int AS requests,
               coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens,
               coalesce(sum(cost), 0)::float8 AS cost
        FROM requests WHERE timestamp >= ${since}
        GROUP BY provider ORDER BY requests DESC
      `,
      prisma.$queryRaw<
        { location: string | null; requests: number; tokens: number; cost: number }[]
      >`
        SELECT client_location AS location, count(*)::int AS requests,
               coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens,
               coalesce(sum(cost), 0)::float8 AS cost
        FROM requests WHERE timestamp >= ${since}
        GROUP BY client_location ORDER BY requests DESC LIMIT 40
      `,
      prisma.$queryRaw<
        { sessions: number; avgCost: number; medianCost: number; avgRequests: number }[]
      >`
        WITH ordered AS (
          SELECT user_id, timestamp, cost,
                 lag(timestamp) OVER (PARTITION BY user_id ORDER BY timestamp) AS prev
          FROM requests WHERE timestamp >= ${since}
        ), flagged AS (
          SELECT user_id, timestamp, cost,
                 CASE WHEN prev IS NULL OR timestamp - prev > interval '30 minutes' THEN 1 ELSE 0 END AS is_new
          FROM ordered
        ), numbered AS (
          SELECT *, sum(is_new) OVER (PARTITION BY user_id ORDER BY timestamp ROWS UNBOUNDED PRECEDING) AS session_num
          FROM flagged
        ), sessions AS (
          SELECT user_id, session_num, count(*)::int AS requests, sum(cost)::float8 AS cost
          FROM numbered GROUP BY 1, 2
        )
        SELECT count(*)::int AS sessions,
               coalesce(avg(cost), 0)::float8 AS "avgCost",
               coalesce((percentile_cont(0.5) WITHIN GROUP (ORDER BY cost)), 0)::float8 AS "medianCost",
               coalesce(avg(requests), 0)::float8 AS "avgRequests"
        FROM sessions
      `,
      prisma.$queryRaw<{ user_id: string; week: Date }[]>`
        SELECT user_id, date_trunc('week', timestamp) AS week
        FROM requests WHERE timestamp >= ${new Date(now - 9 * 7 * 86400_000)}
        GROUP BY 1, 2
      `,
    ]);

  const summary = summaryRows[0] ?? {
    requests: 0,
    inputtokens: 0,
    outputtokens: 0,
    cachereadtokens: 0,
    cachewritetokens: 0,
    cost: 0,
    unpricedrequests: 0,
  };
  const requestsTotal = number(summary.requests);
  const inputTokens = number(summary.inputtokens);
  const outputTokens = number(summary.outputtokens);
  const tokens = inputTokens + outputTokens;
  const cacheReadTokens = number(summary.cachereadtokens);
  const cost = number(summary.cost);
  const pricedInput = inputTokens + cacheReadTokens;

  const computePerMillion = (modelCost: number, modelTokens: number) =>
    modelTokens > 0 ? (modelCost / modelTokens) * 1_000_000 : 0;

  const topModels = modelRows.map((row) => {
    const modelCost = number(row.cost);
    const modelTokens = number(row.tokens);
    return {
      model: row.model,
      provider: row.provider,
      requests: number(row.requests),
      tokens: modelTokens,
      cost: modelCost,
      share: requestsTotal > 0 ? number(row.requests) / requestsTotal : 0,
      costPer1MTokens: computePerMillion(modelCost, modelTokens),
      tokensPerSecond: number(row.tokenspersecond),
      avgLatencyMs: number(row.avglatencyms),
      medianTtftMs: row.medianttftms == null ? null : number(row.medianttftms),
    };
  });

  const modelSpeed = speedRows
    .map((row) => ({
      model: row.model,
      provider: row.provider,
      requests: number(row.requests),
      tokensPerSecond: number(row.tokenspersecond),
      avgLatencyMs: number(row.avglatencyms),
      medianTtftMs: row.medianttftms == null ? null : number(row.medianttftms),
    }))
    .filter((row) => row.tokensPerSecond > 0);

  const providerTotal = providerRows.reduce((sum, row) => sum + number(row.requests), 0);
  const totalTokens = tokens || 1;
  const totalCost = cost || 1;
  const marketShare = providerRows.map((row) => ({
    provider: row.provider,
    requests: number(row.requests),
    tokens: number(row.tokens),
    cost: number(row.cost),
    requestShare: providerTotal > 0 ? number(row.requests) / providerTotal : 0,
    tokenShare: number(row.tokens) / totalTokens,
    costShare: number(row.cost) / totalCost,
  }));

  const locationMap = new Map<string, { requests: number; tokens: number; cost: number }>();
  for (const row of locationRows) {
    const label = parseLocation(row.location);
    const entry = locationMap.get(label) ?? { requests: 0, tokens: 0, cost: 0 };
    entry.requests += number(row.requests);
    entry.tokens += number(row.tokens);
    entry.cost += number(row.cost);
    locationMap.set(label, entry);
  }
  const locationTotal = [...locationMap.values()].reduce((sum, row) => sum + row.requests, 0);
  const geographicBreakdown = [...locationMap.entries()]
    .sort((a, b) => b[1].requests - a[1].requests)
    .slice(0, 12)
    .map(([location, row]) => ({
      location,
      requests: row.requests,
      share: locationTotal > 0 ? row.requests / locationTotal : 0,
      tokens: row.tokens,
      cost: row.cost,
    }));

  const session = sessionRows[0] ?? { sessions: 0, avgCost: 0, medianCost: 0, avgRequests: 0 };
  const weeklyRetention = buildWeeklyRetention(activeRows, 8, now);

  return Response.json({
    generatedAt: new Date(now).toISOString(),
    windowDays: WINDOW_DAYS,
    summary: {
      requests: requestsTotal,
      tokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: number(summary.cachewritetokens),
      cost,
      unpricedRequests: number(summary.unpricedrequests),
      costPer1MTokens: tokens > 0 ? (cost / tokens) * 1_000_000 : 0,
      cacheRatio: pricedInput > 0 ? cacheReadTokens / pricedInput : 0,
      avgCostPerRequest: requestsTotal > 0 ? cost / requestsTotal : 0,
    },
    topModels,
    modelSpeed,
    sessionCost: {
      sessions: number(session.sessions),
      avgCost: number(session.avgCost),
      medianCost: number(session.medianCost),
      avgRequestsPerSession: number(session.avgRequests),
    },
    weeklyRetention,
    marketShare,
    geographicBreakdown,
  });
});
