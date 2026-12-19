/**
 * Monitoring semantics for the public status endpoint.
 *
 * Outcomes are judged over the previous five minutes: real failures, partial
 * stream failures and slow starts count, while policy refusals (budget, balance,
 * usage limits) and client aborts do not. Provider status follows the six
 * most-used paid models over the past week. Pure helpers live here so the rules
 * are testable without a database.
 */
import { prisma } from "./prisma.js";

export type HealthState = "unknown" | "ok" | "degraded" | "down";
export type PublicState = "operational" | "degraded" | "outage" | "no_data";

export const OUTCOME_WINDOW_MS = 5 * 60_000;
export const SLOW_START_MS = 15_000;
export const HEALTH_STATE_PRIORITY: Record<HealthState, number> = {
  unknown: 0,
  ok: 1,
  degraded: 2,
  down: 3,
};

export interface OutcomeRow {
  status: string;
  statusCode?: number | null;
  outcome?: string | null;
  error?: string | null;
  streamRequested?: boolean | null;
  ttftMs?: number | null;
}

/** Refusals for balance, budget, usage/schedule limits or client aborts are not provider failures. */
export function isPolicyRefusal(row: OutcomeRow): boolean {
  if (row.outcome === "client_abort" || row.statusCode === 499) return true;
  const message = row.error ?? "";
  return /(insufficient|balance|budget|quota|usage limit|spending cap|rate limit exceeded for (this api key|your account)|outside its access schedule|not permitted to use model)/i.test(
    message,
  );
}

/** Was this a genuine request failure (including a stream that failed partway)? */
export function isOutcomeFailure(row: OutcomeRow): boolean {
  return row.status !== "success" && !isPolicyRefusal(row);
}

/** A stream that connected successfully but took too long to produce its first visible token. */
export function isSlowStart(row: OutcomeRow): boolean {
  return (
    row.status === "success" &&
    row.streamRequested === true &&
    typeof row.ttftMs === "number" &&
    row.ttftMs > SLOW_START_MS
  );
}

export interface OutcomeSummary {
  status: HealthState;
  total: number;
  failures: number;
  slowStarts: number;
  excluded: number;
}

export function classifyOutcomeRows(rows: OutcomeRow[]): OutcomeSummary {
  const excluded = rows.filter(isPolicyRefusal).length;
  const genuine = rows.filter((row) => !isPolicyRefusal(row));
  const failures = genuine.filter(isOutcomeFailure).length;
  const slowStarts = genuine.filter(isSlowStart).length;
  const total = genuine.length;
  if (rows.length === 0 || total === 0) {
    return { status: "unknown", total, failures, slowStarts, excluded };
  }
  const bad = failures + slowStarts;
  let status: HealthState = "ok";
  if (failures >= 3 && failures / total >= 0.5) status = "down";
  else if (failures > 0 || slowStarts >= 3 || slowStarts / total >= 0.25) status = "degraded";
  return { status, total, failures, slowStarts, excluded };
}

export function worstState(states: HealthState[]): HealthState {
  const known = states.filter((state) => state !== "unknown");
  if (known.length === 0) return "unknown";
  return known.reduce((worst, state) =>
    HEALTH_STATE_PRIORITY[state] > HEALTH_STATE_PRIORITY[worst] ? state : worst,
  );
}

export function toPublicState(state: HealthState): PublicState {
  if (state === "ok") return "operational";
  if (state === "degraded") return "degraded";
  if (state === "down") return "outage";
  return "no_data";
}

/** Free models (e.g. OpenCode Go free tier) do not drive provider status. */
export function isFreeModel(model: string): boolean {
  return /(^|[-_. ])free($|[-_. ])/i.test(model);
}

export async function recentOutcomeSummary(now = new Date()): Promise<OutcomeSummary> {
  const rows = await prisma.request.findMany({
    where: { timestamp: { gte: new Date(now.getTime() - OUTCOME_WINDOW_MS) } },
    select: {
      status: true,
      statusCode: true,
      outcome: true,
      error: true,
      streamRequested: true,
      ttftMs: true,
    },
  });
  return classifyOutcomeRows(rows);
}

export async function recentOutcomeStatus(): Promise<HealthState> {
  try {
    return (await recentOutcomeSummary()).status;
  } catch {
    return "unknown";
  }
}

/** Top six most-used non-free models per provider over the past week. */
export function topModelsByProvider(
  rows: { provider: string; model: string; requests: number }[],
  limit = 6,
) {
  const byProvider = new Map<string, { provider: string; models: { model: string; requests: number }[] }>();
  for (const row of rows) {
    if (isFreeModel(row.model)) continue;
    const group = byProvider.get(row.provider) ?? { provider: row.provider, models: [] };
    group.models.push({ model: row.model, requests: Number(row.requests) });
    byProvider.set(row.provider, group);
  }
  return [...byProvider.values()]
    .map((group) => ({
      ...group,
      models: group.models
        .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
        .slice(0, limit),
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

export interface IncidentRow {
  createdAt: Date;
  consoleStatus: string;
  chatStatus: string;
  apiStatus: string;
  dbStatus: string;
  inferenceStatus: string;
  outcomeStatus?: string;
}

export interface StatusIncident {
  id: string;
  title: string;
  status: "degraded" | "outage";
  startedAt: string;
  resolvedAt: string | null;
  affectedServices: string[];
  description: string;
}

const SERVICE_COLUMNS = ["api", "database", "console", "chat", "inference", "requests"] as const;

function rowServices(row: IncidentRow): Record<(typeof SERVICE_COLUMNS)[number], HealthState> {
  return {
    api: row.apiStatus as HealthState,
    database: row.dbStatus as HealthState,
    console: row.consoleStatus as HealthState,
    chat: row.chatStatus as HealthState,
    inference: row.inferenceStatus as HealthState,
    requests: (row.outcomeStatus ?? "unknown") as HealthState,
  };
}

export function buildIncidents(rows: IncidentRow[]): StatusIncident[] {
  const incidents: StatusIncident[] = [];
  let current: {
    start: Date;
    end: Date;
    services: Set<string>;
    severity: "degraded" | "outage";
    lastAt: number;
  } | null = null;
  const flush = () => {
    if (!current) return;
    const affected = [...current.services];
    incidents.push({
      id: `incident-${current.start.toISOString()}`,
      title: current.severity === "outage" ? "Service outage" : "Degraded service",
      status: current.severity,
      startedAt: current.start.toISOString(),
      resolvedAt: current.end.getTime() === rows[rows.length - 1]?.createdAt.getTime() ? null : current.end.toISOString(),
      affectedServices: affected,
      description: `Affected: ${affected.join(", ")}.`,
    });
    current = null;
  };
  for (const row of rows) {
    const services = rowServices(row);
    const bad = SERVICE_COLUMNS.filter((key) => services[key] === "down" || services[key] === "degraded");
    if (bad.length === 0) {
      flush();
      continue;
    }
    const severity: "degraded" | "outage" = bad.some((key) => services[key] === "down")
      ? "outage"
      : "degraded";
    const at = row.createdAt.getTime();
    if (current && at - current.lastAt <= 6 * 60_000) {
      current.end = row.createdAt;
      current.lastAt = at;
      if (severity === "outage") current.severity = "outage";
      for (const key of bad) current.services.add(key);
    } else {
      flush();
      current = { start: row.createdAt, end: row.createdAt, services: new Set(bad), severity, lastAt: at };
    }
  }
  flush();
  return incidents.slice(-50);
}
