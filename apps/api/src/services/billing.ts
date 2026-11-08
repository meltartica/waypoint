/**
 * Usage export (T3-2): every request as a row, or a pre-aggregated breakdown, in CSV or
 * JSON, so it can be reconciled in a spreadsheet or loaded into a warehouse. It is
 * *streamed* rather than assembled in memory, because a year of requests is hundreds of
 * thousands of rows and the whole point of this gateway is that it does not hold that in
 * RAM.
 *
 * ## The honesty rules, because these rows are a claim about money
 *
 * 1. **`unpriced` is always reported.** A model with no catalog price is charged at 0,
 *    so a total that hides the count is a total that may be too low, presented as exact.
 * 2. **Cache tokens are reported separately, never added in.** They are prompt tokens
 *    the provider served cheaply, not extra tokens; adding them would inflate the count.
 * 3. **Failed requests contribute no cost and no tokens** - nothing was billed - and the
 *    count of them is shown, because "0 cost, 8 requests" is a fact worth seeing.
 * 4. **A window is `[from, to)`.** Half-open, so two adjacent months cannot both count a
 *    request on a boundary and the same request cannot be billed twice.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

/** The aggregate shape every breakdown shares. */
const AGG = Prisma.raw(`
  count(*)::int AS requests,
  coalesce(sum(input_tokens), 0)::int AS input,
  coalesce(sum(output_tokens), 0)::int AS output,
  coalesce(sum(cache_read_tokens), 0)::int AS "cacheRead",
  coalesce(sum(cache_write_tokens), 0)::int AS "cacheWrite",
  coalesce(sum(cost), 0)::float8 AS cost,
  count(*) FILTER (WHERE unpriced)::int AS unpriced,
  count(*) FILTER (WHERE status <> 'success')::int AS failed,
  coalesce(avg(latency_ms), 0)::float8 AS "avgLatencyMs"
`);

export interface Totals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  unpriced: number;
  failed: number;
  avgLatencyMs: number;
}

/** A half-open window, `[from, to)`. */
export interface Window {
  from: Date;
  to: Date;
}

/** Parse `YYYY-MM` into a calendar month, in server time - the same frame the caps use. */
export function monthWindow(month: string): Window | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { from: new Date(year, monthIndex, 1), to: new Date(year, monthIndex + 1, 1) };
}

/** The month a timestamp falls in, as `YYYY-MM`, in server time. */
export function monthOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * Raw rows arrive typed by the caller's `$queryRaw<T>`, which is a plain interface rather
 * than a record, so the shape is narrowed here once instead of at every call site.
 */
function toTotals(row: object | undefined): Totals {
  const r = (row ?? {}) as Record<string, unknown>;
  return {
    requests: Number(r.requests ?? 0),
    input: Number(r.input ?? 0),
    output: Number(r.output ?? 0),
    cacheRead: Number(r.cacheRead ?? 0),
    cacheWrite: Number(r.cacheWrite ?? 0),
    cost: Number(r.cost ?? 0),
    unpriced: Number(r.unpriced ?? 0),
    failed: Number(r.failed ?? 0),
    avgLatencyMs: Number(r.avgLatencyMs ?? 0),
  };
}

/* ────────────────────────────── Export ────────────────────────────── */

export type ExportKind = "requests" | "models" | "providers" | "users" | "days";

export interface ExportOptions {
  window: Window;
  userId: string | null;
  kind: ExportKind;
  includeUsers: boolean;
}

const REQUEST_COLUMNS = [
  "id",
  "timestamp",
  "user_id",
  "gateway_key_prefix",
  "provider",
  "model",
  "status",
  "status_code",
  "outcome",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost",
  "unpriced",
  "latency_ms",
  "ttft_ms",
  "upstream_attempts",
  "client_ip",
  "user_agent",
  "error",
] as const;

/**
 * Rows for an export, yielded in batches.
 *
 * Lazy on purpose: the route turns this into a streamed response, so a 200k-row export
 * moves through memory 1000 rows at a time instead of all at once. Keyset pagination on
 * `id` (ascending) rather than OFFSET, so the database is not asked to walk and discard
 * everything before each page.
 */
export async function* exportRows(opts: ExportOptions): AsyncGenerator<Record<string, unknown>> {
  if (opts.kind !== "requests") {
    for (const row of await exportAggregates(opts)) yield row;
    return;
  }

  const scope = opts.userId === null ? Prisma.sql`TRUE` : Prisma.sql`user_id = ${opts.userId}::text`;
  const BATCH = 1000;
  let cursor: string | null = null;

  while (true) {
    // Annotated rather than inferred: the loop reads its own `cursor` back out of these
    // rows, and inference across that cycle degrades to `any`.
    const rows: Record<string, unknown>[] = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT id, timestamp, user_id, gateway_key_prefix, provider, model, status, status_code,
             outcome, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             cost, unpriced, latency_ms, ttft_ms, upstream_attempts, client_ip, user_agent, error
      FROM requests
      WHERE timestamp >= ${opts.window.from} AND timestamp < ${opts.window.to} AND ${scope}
        ${cursor ? Prisma.sql`AND id > ${cursor}` : Prisma.empty}
      ORDER BY id ASC
      LIMIT ${BATCH}
    `;
    if (rows.length === 0) return;
    for (const row of rows) {
      yield Object.fromEntries(
        REQUEST_COLUMNS.map((column) => [
          column,
          // Dates are ISO, so a spreadsheet reads them; anything else is passed through.
          row[column] instanceof Date ? (row[column] as Date).toISOString() : row[column],
        ]),
      );
    }
    if (rows.length < BATCH) return;
    cursor = String(rows[rows.length - 1].id);
  }
}

async function exportAggregates(opts: ExportOptions): Promise<Record<string, unknown>[]> {
  const scope = opts.userId === null ? Prisma.sql`TRUE` : Prisma.sql`user_id = ${opts.userId}::text`;
  const range = Prisma.sql`timestamp >= ${opts.window.from} AND timestamp < ${opts.window.to} AND ${scope}`;

  if (opts.kind === "models" || opts.kind === "providers") {
    const column = opts.kind === "models" ? Prisma.sql`model` : Prisma.sql`provider`;
    const rows = await prisma.$queryRaw<(Totals & { key: string })[]>`
      SELECT ${column} AS key, ${AGG} FROM requests WHERE ${range} GROUP BY ${column} ORDER BY cost DESC
    `;
    return rows.map((row) => ({ ...toTotals(row), key: row.key }));
  }

  if (opts.kind === "days") {
    const rows = await prisma.$queryRaw<(Totals & { day: Date })[]>`
      SELECT date_trunc('day', timestamp) AS day, ${AGG} FROM requests WHERE ${range} GROUP BY day ORDER BY day ASC
    `;
    return rows.map((row) => ({ ...toTotals(row), day: new Date(row.day).toISOString().slice(0, 10) }));
  }

  // Users: the same permission gate as the statement, so an export cannot leak what the
  // page would not show.
  if (!opts.includeUsers) return [];
  const rows = await prisma.$queryRaw<(Totals & { user_id: string; email: string | null })[]>`
    SELECT r.user_id, coalesce(u.email, r.user_id) AS email,
           count(r.id)::int AS requests,
           coalesce(sum(r.input_tokens), 0)::int AS input,
           coalesce(sum(r.output_tokens), 0)::int AS output,
           coalesce(sum(r.cache_read_tokens), 0)::int AS "cacheRead",
           coalesce(sum(r.cache_write_tokens), 0)::int AS "cacheWrite",
           coalesce(sum(r.cost), 0)::float8 AS cost,
           count(*) FILTER (WHERE r.unpriced)::int AS unpriced,
           count(*) FILTER (WHERE r.status <> 'success')::int AS failed,
           coalesce(avg(r.latency_ms), 0)::float8 AS "avgLatencyMs"
    FROM requests r LEFT JOIN users u ON u.id = r.user_id
    WHERE r.timestamp >= ${opts.window.from} AND r.timestamp < ${opts.window.to}
    GROUP BY r.user_id, email ORDER BY cost DESC
  `;
  return rows.map((row) => ({ ...toTotals(row), key: row.user_id, email: row.email }));
}

/**
 * CSV, quoted only where it must be.
 *
 * A value is quoted when it contains a comma, a quote, a newline or leading/trailing
 * space, and internal quotes are doubled - RFC 4180, which is what spreadsheets expect.
 * Quoting everything would also be valid and would make every number arrive as text in
 * some tools, which is why it is conditional.
 */
export function csvValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n\r]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvHeader(row: Record<string, unknown>): string {
  return Object.keys(row).map(csvValue).join(",");
}

export function csvRow(row: Record<string, unknown>, columns?: string[]): string {
  const keys = columns ?? Object.keys(row);
  return keys.map((key) => csvValue(row[key])).join(",");
}

/** The columns a CSV of this kind will have, so a header can precede the rows. */
export function exportColumns(kind: ExportKind): string[] {
  if (kind === "requests") return [...REQUEST_COLUMNS];
  if (kind === "days") return ["day", "requests", "input", "output", "cacheRead", "cacheWrite", "cost", "unpriced", "failed", "avgLatencyMs"];
  if (kind === "users") return ["key", "email", "requests", "input", "output", "cacheRead", "cacheWrite", "cost", "unpriced", "failed", "avgLatencyMs"];
  return ["key", "requests", "input", "output", "cacheRead", "cacheWrite", "cost", "unpriced", "failed", "avgLatencyMs"];
}
