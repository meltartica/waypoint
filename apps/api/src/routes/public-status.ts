/**
 * Public GET /status (proxied as /api/status): current service state, incidents,
 * one week of three-hour history, recent request outcomes and provider plans.
 * No authentication: the status page and uptime monitors read this endpoint.
 */
import { Hono } from "hono";
import pkg from "../../package.json";
import { prisma } from "../services/prisma.js";
import { sampleHealthNow } from "./health.js";
import {
  buildIncidents,
  classifyOutcomeRows,
  recentOutcomeSummary,
  toPublicState,
  topModelsByProvider,
  worstState,
  type HealthState,
  type IncidentRow,
  type OutcomeRow,
} from "../services/status-monitor.js";


export const publicStatusRoutes = new Hono();

const WINDOW_DAYS = 7;
const BUCKET_MS = 3 * 3600_000;
const BUCKET_COUNT = (7 * 24) / 3;

type BucketRow = {
  bucket: Date;
  api: string;
  database: string;
  console: string;
  chat: string;
  inference: string;
  requests: string;
  samples: number;
};

function bucketStart(at: number): number {
  const epoch = Date.UTC(2000, 0, 1);
  return epoch + Math.floor((at - epoch) / BUCKET_MS) * BUCKET_MS;
}

function bucketStatus(rows: BucketRow[]): Record<string, HealthState> {
  const worst = (key: keyof Pick<BucketRow, "api" | "database" | "console" | "chat" | "inference" | "requests">) => {
    const states = rows.map((row) => row[key] as HealthState);
    return worstState(states);
  };
  return {
    api: worst("api"),
    database: worst("database"),
    console: worst("console"),
    chat: worst("chat"),
    inference: worst("inference"),
    requests: worst("requests"),
  };
}

async function readBuckets(now: number) {
  const since = new Date(now - WINDOW_DAYS * 86400_000);
  const rows = await prisma.$queryRaw<BucketRow[]>`
    SELECT date_bin('3 hours', created_at, TIMESTAMP '2000-01-01') AS bucket,
           CASE WHEN bool_or(api_status = 'down') THEN 'down'
                WHEN bool_or(api_status = 'degraded') THEN 'degraded'
                WHEN bool_or(api_status = 'ok') THEN 'ok' ELSE 'unknown' END AS api,
           CASE WHEN bool_or(db_status = 'down') THEN 'down'
                WHEN bool_or(db_status = 'degraded') THEN 'degraded'
                WHEN bool_or(db_status = 'ok') THEN 'ok' ELSE 'unknown' END AS database,
           CASE WHEN bool_or(console_status = 'down') THEN 'down'
                WHEN bool_or(console_status = 'degraded') THEN 'degraded'
                WHEN bool_or(console_status = 'ok') THEN 'ok' ELSE 'unknown' END AS console,
           CASE WHEN bool_or(chat_status = 'down') THEN 'down'
                WHEN bool_or(chat_status = 'degraded') THEN 'degraded'
                WHEN bool_or(chat_status = 'ok') THEN 'ok' ELSE 'unknown' END AS chat,
           CASE WHEN bool_or(inference_status = 'down') THEN 'down'
                WHEN bool_or(inference_status = 'degraded') THEN 'degraded'
                WHEN bool_or(inference_status = 'ok') THEN 'ok' ELSE 'unknown' END AS inference,
           CASE WHEN bool_or(outcome_status = 'down') THEN 'down'
                WHEN bool_or(outcome_status = 'degraded') THEN 'degraded'
                WHEN bool_or(outcome_status = 'ok') THEN 'ok' ELSE 'unknown' END AS requests,
           count(*)::int AS samples
    FROM health_checks
    WHERE created_at >= ${since}
    GROUP BY 1
    ORDER BY 1
  `;
  const byBucket = new Map<number, BucketRow[]>();
  for (const row of rows) {
    const key = bucketStart(new Date(row.bucket).getTime());
    const list = byBucket.get(key) ?? [];
    list.push(row);
    byBucket.set(key, list);
  }
  const currentStart = bucketStart(now);
  return Array.from({ length: BUCKET_COUNT }, (_, index) => {
    const start = currentStart - (BUCKET_COUNT - 1 - index) * BUCKET_MS;
    const samples = byBucket.get(start) ?? [];
    const services = bucketStatus(samples);
    const overall = toPublicState(worstState(Object.values(services)));
    return {
      start: new Date(start).toISOString(),
      end: new Date(start + BUCKET_MS).toISOString(),
      status: overall,
      services: Object.fromEntries(
        Object.entries(services).map(([name, state]) => [name, toPublicState(state)]),
      ),
      samples: samples.reduce((sum, row) => sum + Number(row.samples ?? 0), 0),
    };
  });
}

async function readProviders() {
  const weekAgo = new Date(Date.now() - 7 * 86400_000);
  const totals = await prisma.request.groupBy({
    by: ["provider", "model"],
    where: { timestamp: { gte: weekAgo } },
    _count: { _all: true },
  });
  const plans = topModelsByProvider(
    totals.map((row) => ({
      provider: row.provider,
      model: row.model,
      requests: row._count._all,
    })),
    6,
  );
  const recent = await prisma.request.findMany({
    where: { timestamp: { gte: new Date(Date.now() - 5 * 60_000) } },
    select: {
      provider: true,
      model: true,
      status: true,
      statusCode: true,
      outcome: true,
      error: true,
      streamRequested: true,
      ttftMs: true,
    },
  });
  const byModel = new Map<string, OutcomeRow[]>();
  for (const row of recent) {
    const key = `${row.provider}\u0000${row.model}`;
    const list = byModel.get(key) ?? [];
    list.push(row);
    byModel.set(key, list);
  }
  return plans.map((plan) => {
    const models = plan.models.map((entry) => {
      const state = classifyOutcomeRows(byModel.get(`${plan.provider}\u0000${entry.model}`) ?? []).status;
      return { ...entry, status: toPublicState(state) };
    });
    const states = plan.models.map(
      (entry) => classifyOutcomeRows(byModel.get(`${plan.provider}\u0000${entry.model}`) ?? []).status,
    );
    return { provider: plan.provider, status: toPublicState(worstState(states)), models };
  });
}

publicStatusRoutes.get("/status", async (c) => {
  await sampleHealthNow();
  const now = Date.now();
  const latest = await prisma.healthCheck.findFirst({
    orderBy: { createdAt: "desc" },
    select: {
      createdAt: true,
      apiStatus: true,
      dbStatus: true,
      consoleStatus: true,
      chatStatus: true,
      inferenceStatus: true,
      outcomeStatus: true,
    },
  });
  const since = new Date(now - WINDOW_DAYS * 86400_000);
  const incidentRows = await prisma.healthCheck.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: "asc" },
    select: {
      createdAt: true,
      apiStatus: true,
      dbStatus: true,
      consoleStatus: true,
      chatStatus: true,
      inferenceStatus: true,
      outcomeStatus: true,
    },
  });
  const states: Record<string, HealthState> = {
    api: (latest?.apiStatus ?? "unknown") as HealthState,
    inference: (latest?.inferenceStatus ?? "unknown") as HealthState,
    database: (latest?.dbStatus ?? "unknown") as HealthState,
    console: (latest?.consoleStatus ?? "unknown") as HealthState,
    chat: (latest?.chatStatus ?? "unknown") as HealthState,
    requests: (latest?.outcomeStatus ?? "unknown") as HealthState,
  };
  const [history, providers, recent] = await Promise.all([
    readBuckets(now),
    readProviders(),
    recentOutcomeSummary(new Date(now)),
  ]);
  return c.json({
    status: toPublicState(
      worstState([states.api, states.inference, states.database, states.console, states.chat]),
    ),
    updatedAt: (latest?.createdAt ?? new Date(now)).toISOString(),
    version: pkg.version,
    services: Object.fromEntries(
      Object.entries(states).map(([name, state]) => [name, toPublicState(state)]),
    ),
    requests: {
      windowMinutes: 5,
      status: toPublicState(recent.status),
      total: recent.total,
      failures: recent.failures,
      slowStarts: recent.slowStarts,
      excluded: recent.excluded,
    },
    incidents: buildIncidents(incidentRows as IncidentRow[]),
    history,
    providers,
    generatedAt: new Date(now).toISOString(),
  });
});
