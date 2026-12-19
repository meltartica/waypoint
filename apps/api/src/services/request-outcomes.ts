/**
 * Aggregates request outcomes by HTTP status and time bucket for the console
 * Errors page, preserving the status category and share invariants.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { RANGE_SPEC, type Range } from "./analytics.js";

export type OutcomeCategory = "succeeded" | "failed" | "rejected" | "cancelled";

export interface OutcomePoint {
  bucket: string;
  succeeded: number;
  failed: number;
  rejected: number;
  cancelled: number;
}

export interface OutcomeStatusRow {
  key: string;
  code: number | null;
  label: string;
  count: number;
  share: number;
  category: OutcomeCategory;
}

export interface OutcomesPayload {
  range: Range;
  unit: "hour" | "day" | "month";
  since: string | null;
  total: number;
  series: OutcomePoint[];
  statuses: OutcomeStatusRow[];
}

const STATUS_LABELS: Record<number, string> = {
  400: "Bad request",
  401: "Unauthorized",
  402: "Payment required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  410: "Gone",
  413: "Payload too large",
  422: "Unprocessable",
  429: "Rate limited",
  499: "Cancelled",
  500: "Server error",
  502: "Bad gateway",
  503: "Unavailable",
  504: "Timeout",
};

/** Category for one request outcome/status pair. */
export function outcomeCategory(code: number, outcome: string | null | undefined): OutcomeCategory {
  if (outcome === "client_abort" || code === 499) return "cancelled";
  if (code >= 500) return "failed";
  if (code >= 400) return "rejected";
  return "succeeded";
}

export function statusLabel(code: number): string {
  return STATUS_LABELS[code] ?? "Other errors";
}

function advance(date: Date, unit: "hour" | "day" | "month"): Date {
  const next = new Date(date);
  if (unit === "hour") next.setUTCHours(next.getUTCHours() + 1);
  else if (unit === "day") next.setUTCDate(next.getUTCDate() + 1);
  else next.setUTCMonth(next.getUTCMonth() + 1, 1);
  return next;
}

function truncate(date: Date, unit: "hour" | "day" | "month"): Date {
  const next = new Date(date);
  if (unit === "hour") next.setUTCMinutes(0, 0, 0);
  else if (unit === "day") next.setUTCHours(0, 0, 0, 0);
  else {
    next.setUTCDate(1);
    next.setUTCHours(0, 0, 0, 0);
  }
  next.setUTCMilliseconds(0);
  return next;
}

interface RawOutcomeRow {
  bucket: Date | string;
  code: number;
  outcome: string;
  count: number;
}

export async function getOutcomeStats(opts: {
  userId: string | null;
  range: Range;
}): Promise<OutcomesPayload> {
  const { userId, range } = opts;
  const spec = RANGE_SPEC[range];
  const now = new Date();
  const since = spec.sinceMs === null ? null : new Date(now.getTime() - spec.sinceMs);
  const rows = await prisma.$queryRaw<RawOutcomeRow[]>(Prisma.sql`
    SELECT date_trunc(${spec.unit}, timestamp) AS bucket,
      CASE
        WHEN outcome = 'client_abort' THEN 499
        ELSE COALESCE(status_code, CASE status
          WHEN 'success' THEN 200
          WHEN 'rate_limited' THEN 429
          ELSE 500
        END)
      END::int AS code,
      COALESCE(outcome, '') AS outcome,
      count(*)::int AS count
    FROM requests
    WHERE (${userId}::text IS NULL OR user_id = ${userId})
      AND timestamp >= ${since ?? new Date(0)}
    GROUP BY 1, 2, 3
    ORDER BY 1
  `);

  const buckets = new Map<string, OutcomePoint>();
  const statusCounts = new Map<string, OutcomeStatusRow>();
  let total = 0;

  for (const row of rows) {
    const bucketDate = row.bucket instanceof Date ? row.bucket : new Date(row.bucket);
    const bucket = bucketDate.toISOString();
    const category = outcomeCategory(Number(row.code), row.outcome);
    const count = Number(row.count) || 0;
    if (count <= 0) continue;
    total += count;
    const point = buckets.get(bucket) ?? {
      bucket,
      succeeded: 0,
      failed: 0,
      rejected: 0,
      cancelled: 0,
    };
    point[category] += count;
    buckets.set(bucket, point);

    const code = Number(row.code);
    const key = category === "succeeded" ? "succeeded" : category === "cancelled" ? "cancelled" : String(code);
    const label =
      category === "succeeded"
        ? "Succeeded"
        : category === "cancelled"
          ? "Cancelled"
          : statusLabel(code);
    const status = statusCounts.get(key) ?? {
      key,
      code: category === "succeeded" || category === "cancelled" ? null : code,
      label,
      count: 0,
      share: 0,
      category,
    };
    status.count += count;
    statusCounts.set(key, status);
  }

  // Fill quiet buckets between the ends of the chart so gaps stay visible.
  const sortedBuckets = [...buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
  let series: OutcomePoint[] = sortedBuckets;
  if (sortedBuckets.length > 0 && range !== "total") {
    const start = truncate(since ?? new Date(sortedBuckets[0].bucket), spec.unit);
    const end = truncate(now, spec.unit);
    const byBucket = new Map(sortedBuckets.map((point) => [point.bucket, point]));
    const filled: OutcomePoint[] = [];
    for (let cursor = start; cursor.getTime() <= end.getTime(); cursor = advance(cursor, spec.unit)) {
      const key = cursor.toISOString();
      filled.push(
        byBucket.get(key) ?? {
          bucket: key,
          succeeded: 0,
          failed: 0,
          rejected: 0,
          cancelled: 0,
        },
      );
    }
    series = filled;
  }

  const statuses = [...statusCounts.values()];
  for (const status of statuses) status.share = total > 0 ? status.count / total : 0;
  statuses.sort((a, b) => {
    if (a.key === "succeeded") return -1;
    if (b.key === "succeeded") return 1;
    if (a.code !== null && b.code !== null) return a.code - b.code;
    if (a.code !== null) return -1;
    if (b.code !== null) return 1;
    return a.label.localeCompare(b.label);
  });

  return {
    range,
    unit: spec.unit,
    since: since?.toISOString() ?? null,
    total,
    series,
    statuses,
  };
}
