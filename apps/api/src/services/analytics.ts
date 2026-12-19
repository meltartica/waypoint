import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { PROVIDER_MAP } from "./pricing.js";
import { modelRowsWithNames } from "./analytics-models.js";
import { requestMetadataFields, requestMetadataSelect } from "../middleware/request-metadata.js";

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

export const RANGE_SPEC: Record<Range, { unit: "hour" | "day" | "month"; sinceMs: number | null }> = {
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
  /** The provider that served most of this model's requests; used for the mark beside the name. */
  provider: string;
  /** models.dev display name, when the catalog knows this model. */
  name: string | null;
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
  totals: {
    cost: number;
    requests: number;
    tokens: number;
    unpriced: number;
    /**
     * Provider cache tokens, summed over the range.
     *
     * Reported separately from `tokens` because they are not extra tokens: they
     * are prompt tokens the provider served from its cache, which is why they are
     * cheaper. Adding them to `tokens` would double-count on the OpenAI family.
     */
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /**
     * Cache reads as a share of prompt tokens: `cacheRead / (input + cacheRead)`.
     *
     * **Direction of the bias, so the number is not over-read:** for providers
     * whose reported `input_tokens` already contains cached tokens (the OpenAI
     * family, per `CACHE_INSIDE_INPUT`), this understates the share, because the
     * denominator double-counts the cached part. For Anthropic-style providers,
     * whose input excludes cache reads, it is exact. It is a trend indicator, not
     * an accounting figure.
     */
    cacheReadShare: number;
  };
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
  // `total` gets MONTHLY buckets, not one "Total" bar: a single column cannot answer "how has this
  // grown", which is the only reason to pick that range. `unit` is already `month` for it; the query
  // starts from the epoch. Empty months are filled in on the client, which knows its own axis.
  const rows = await prisma.$queryRaw<(UsageAggregate & { bucket: Date })[]>`
    SELECT date_trunc(${unit}, timestamp) AS bucket, ${AGGREGATE_COLUMNS}
    FROM requests
    WHERE user_id = ${userId} AND timestamp >= ${since}
    GROUP BY bucket
    ORDER BY bucket ASC
  `;
  const series: SeriesPoint[] = rows.map((row) => ({
    ...toAggregate(row),
    bucket: new Date(row.bucket).toISOString(),
  }));

  /*
   * One row per model id, with a REPRESENTATIVE provider: `mode()` picks the one that served most of
   * this model's requests, which is the right mark to show (and the right provider to name) when a
   * model is routable through several. The row still merges them - two rows for one model would be
   * two half-bars in a ranking, and the totals would stop adding up to what the cards say.
   */
  const modelRows = await prisma.$queryRaw<(UsageAggregate & { model: string; provider: string })[]>`
    SELECT model, mode() WITHIN GROUP (ORDER BY provider) AS provider, ${AGGREGATE_COLUMNS}
    FROM requests
    WHERE user_id = ${userId} AND timestamp >= ${since}
    GROUP BY model
    ORDER BY cost DESC
  `;

  /*
   * The aggregate columns come from the SQL row; the name and provider come from the price
   * snapshot. Merged here so `ModelRow` stays one shape for the dashboard and its cards.
   */
  // Named rows only; the helper owns that rule. Totals and the request log keep every row.
  const byModel: ModelRow[] = (await modelRowsWithNames(modelRows)).map((row) => ({
    ...toAggregate(row),
    model: row.model,
    provider: row.provider,
    name: row.name,
  }));

  const promptTokens = totalsAgg.input + totalsAgg.cacheRead;

  const payload: AnalyticsPayload = {
    range,
    since: since.toISOString(),
    totals: {
      cost: totalsAgg.cost,
      requests: totalsAgg.requests,
      tokens: totalsAgg.input + totalsAgg.output,
      unpriced: unpricedCount,
      cacheReadTokens: totalsAgg.cacheRead,
      cacheWriteTokens: totalsAgg.cacheWrite,
      cacheReadShare: promptTokens > 0 ? totalsAgg.cacheRead / promptTokens : 0,
    },
    series,
    byModel,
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
  items: ({
    id: string;
    provider: string;
    model: string;
    /** models.dev display name, when the catalog knows this model; null otherwise. */
    name: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cost: number;
    unpriced: boolean;
    latencyMs: number;
    /**
     * Time to first visible token, ms. Null for buffered calls and for rows
     * recorded before the column existed.
     */
    ttftMs: number | null;
    /**
     * Average output tokens per second across the WHOLE request
     * (`outputTokens / latencyMs`).
     * Deliberately not divided by the post-first-token window. That window can be
     * tens of milliseconds — the visible text arrives in a burst after a long
     * silent reasoning phase — while `outputTokens` also counts the tokens
     * produced during that silence, which produced absurd figures (~1857 tok/s
     * measured for a short reply). Averaging over the full request keeps the
     * number meaningful and consistent with what the provider bills. The wait
     * before the first token is reported separately as `ttftMs`.
     */
    tokensPerSecond: number | null;
    status: string;
    /**
     * HTTP-style status: 200 on success, the upstream provider's code on failure
     * (400/401/429/5xx). Rows written before failures were recorded have no
     * stored code, so it is derived from `status` rather than left blank.
     */
    statusCode: number | null;
    /**
     * Which credential made the call, and from where. Null for a dashboard JWT
     * (no key behind it) and for rows written before these were recorded.
     * `gatewayKeyPrefix` is the display prefix (`sk_abc123…`), never the key.
     */
    gatewayKeyPrefix: string | null;
    clientIp: string | null;
    userAgent: string | null;
    timestamp: Date;
  } & ReturnType<typeof requestMetadataFields>)[];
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
        ttftMs: true,
        status: true,
        statusCode: true,
        error: true,
        gatewayKeyPrefix: true,
        clientIp: true,
        userAgent: true,
        ...requestMetadataSelect,
        timestamp: true,
      },
    }),
    prisma.request.count({ where }),
  ]);

  // Attach the models.dev display name per row, using the same lookup the
  // byModel breakdown uses: one batched query for the page's distinct pairs.
  const nameKeys = [
    ...new Set(
      items
        .map((item) => {
          const mapped = PROVIDER_MAP[item.provider];
          return mapped ? `${mapped}:${item.model}` : null;
        })
        .filter((k): k is string => k !== null),
    ),
  ];
  const named = nameKeys.length
    ? await prisma.modelPrice.findMany({
        where: { OR: nameKeys.map((k) => ({ provider: k.split(":")[0], model: k.slice(k.indexOf(":") + 1) })) },
        select: { provider: true, model: true, name: true },
      })
    : [];
  const nameIndex = new Map(named.map((n) => [`${n.provider}:${n.model}`, n.name]));

  const namedItems = items.map((item) => {
    const mapped = PROVIDER_MAP[item.provider];
    const name = mapped ? (nameIndex.get(`${mapped}:${item.model}`) ?? null) : null;

    // Derived here so every client agrees on one definition. Null only when the
    // request produced no output or recorded no duration.
    const tokensPerSecond =
      item.latencyMs > 0 && item.outputTokens > 0
        ? item.outputTokens / (item.latencyMs / 1000)
        : null;

    // Rows predating status_code carry only the status string; map it so the log
    // never shows a blank where a code belongs.
    const statusCode =
      item.statusCode ??
      (item.status === "success" ? 200 : item.status === "rate_limited" ? 429 : 500);

    return { ...item, name, tokensPerSecond, statusCode, ...requestMetadataFields(item) };
  });

  return { items: namedItems, total, page, pageSize };
}
