/**
 * Spend caps: the one thing the gateway tracked and never bounded.
 *
 * Cost has been recorded on every `requests` row since the beginning, and nothing
 * ever stopped a caller from spending. A runaway agent loop, a retry storm, or a
 * misconfigured client could therefore bill without limit, and the only signal was
 * a number on the dashboard after the fact.
 *
 * ## The three scopes, and why all three exist
 *
 * - **Per key** bounds one credential. This is what a key budget is for: "this
 *   integration may spend $20 a month".
 * - **Per user** bounds a person. Without it, someone with five keys gets five
 *   times the allowance, so key budgets alone cannot express a personal cap.
 * - **Instance** bounds everything. It is the backstop that does not depend on
 *   anyone having configured a key correctly.
 *
 * They are checked independently and the LOWEST wins: a request is refused if it
 * breaches any of them. Nothing is averaged or combined, because "which cap did I
 * hit" has to be answerable.
 *
 * ## Enforcement precision, stated honestly
 *
 * The spend figure is a SQL `SUM(cost)` over the period, cached for a short TTL.
 * An exact cap would need a counter on the write path maintained in lockstep with
 * the request log, which adds a coordination problem to every request to save a
 * few seconds of overshoot. So the cap is **soft at the edges**: it can overshoot
 * by up to `BUDGET_CACHE_TTL_MS` of traffic (default 10s), and never undershoots.
 * That trade is the whole design, and the UI says so rather than implying the
 * number is exact.
 *
 * ## Cost is written asynchronously
 *
 * `requests` rows are written by the log queue, so a request that finished a
 * moment ago may not be summed yet. The cap therefore lags by one queue flush as
 * well as the cache TTL. Both are small, both are in the safe direction only in
 * combination with the TTL, and both are documented rather than papered over.
 */
import { prisma } from "./prisma.js";

export type BudgetPeriod = "day" | "month" | "total";
export type BudgetAction = "warn" | "block";

export interface Budget {
  limitUsd: number;
  period: BudgetPeriod;
  action: BudgetAction;
}

/** Where a budget came from, for the message and the UI. */
export type BudgetScope = "key" | "user" | "instance";

export interface BudgetStatus {
  scope: BudgetScope;
  /** Present for key/user scopes. */
  id?: string;
  label?: string;
  limitUsd: number;
  spentUsd: number;
  /** `spent / limit`, not clamped: over 1 means over budget. */
  fraction: number;
  period: BudgetPeriod;
  action: BudgetAction;
  /** When the current period began, and when it rolls over (null for `total`). */
  periodStart: string;
  resetsAt: string | null;
  exceeded: boolean;
}

const PERIODS: BudgetPeriod[] = ["day", "month", "total"];
const ACTIONS: BudgetAction[] = ["warn", "block"];

/**
 * Parse a stored budget.
 *
 * A limit of 0 is **rejected** rather than treated as "spend nothing" or as
 * "unlimited": both readings are plausible, and a value with two plausible
 * meanings is how a cap silently does nothing. Absent means no budget.
 * A malformed value is treated as NO budget, and that direction is deliberate:
 * refusing every request because a JSON column is malformed would turn a
 * configuration typo into an outage, while ignoring it can be seen and fixed on
 * the budgets page, which reports the parse failure.
 */
export function parseBudget(stored: unknown): Budget | null {
  if (stored == null) return null;
  let value: unknown = stored;
  // The column is JSON, but a value written through raw SQL can arrive as text.
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;
  const limit = Number(raw.limitUsd);
  if (!Number.isFinite(limit) || limit <= 0) return null;

  const period = typeof raw.period === "string" && PERIODS.includes(raw.period as BudgetPeriod)
    ? (raw.period as BudgetPeriod)
    : "month";
  const action = typeof raw.action === "string" && ACTIONS.includes(raw.action as BudgetAction)
    ? (raw.action as BudgetAction)
    : "block";

  return { limitUsd: limit, period, action };
}

/** The start of the current period, and when it rolls over. */
export function periodWindow(period: BudgetPeriod, now = new Date()): { start: Date; resetsAt: Date | null } {
  if (period === "total") return { start: new Date(0), resetsAt: null };
  const start = new Date(now);
  if (period === "day") {
    start.setHours(0, 0, 0, 0);
    const resetsAt = new Date(start);
    resetsAt.setDate(resetsAt.getDate() + 1);
    return { start, resetsAt };
  }
  // Calendar month, not "30 days": a monthly budget that resets on the 14th is
  // not what anyone means by "per month".
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  const resetsAt = new Date(start);
  resetsAt.setMonth(resetsAt.getMonth() + 1);
  return { start, resetsAt };
}

/*
 * Spend cache.
 *
 * Keyed by scope so a key budget does not recompute the user and instance totals,
 * and bounded by a TTL rather than invalidated on every logged request: an
 * invalidation per request would put the same SUM back on the hot path under
 * exactly the load the cap exists for.
 */
const TTL_MS = Number(process.env.BUDGET_CACHE_TTL_MS ?? 10_000);
const spendCache = new Map<string, { spent: number; at: number }>();
export function invalidateBudgetCache(): void {
  spendCache.clear();
  instanceCache = null;
}

async function spendSince(scope: BudgetScope, id: string | undefined, start: Date): Promise<number> {
  const cacheKey = `${scope}:${id ?? "-"}:${start.getTime()}`;
  if (TTL_MS > 0) {
    const hit = spendCache.get(cacheKey);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.spent;
  }

  const rows =
    scope === "key"
      ? await prisma.$queryRaw<{ spent: number | null }[]>`
          SELECT coalesce(sum(cost), 0)::float8 AS spent FROM requests
          WHERE gateway_key_id = ${id} AND timestamp >= ${start}
        `
      : scope === "user"
        ? await prisma.$queryRaw<{ spent: number | null }[]>`
            SELECT coalesce(sum(cost), 0)::float8 AS spent FROM requests
            WHERE user_id = ${id} AND timestamp >= ${start}
          `
        : await prisma.$queryRaw<{ spent: number | null }[]>`
            SELECT coalesce(sum(cost), 0)::float8 AS spent FROM requests
            WHERE timestamp >= ${start}
          `;

  const spent = Number(rows[0]?.spent ?? 0);
  if (TTL_MS > 0) spendCache.set(cacheKey, { spent, at: Date.now() });
  return spent;
}

/** Evaluate one budget against what its scope has actually spent. */
export async function evaluateBudget(
  scope: BudgetScope,
  id: string | undefined,
  budget: Budget,
  label?: string,
): Promise<BudgetStatus> {
  const { start, resetsAt } = periodWindow(budget.period);
  const spent = await spendSince(scope, id, start);
  return {
    scope,
    id,
    label,
    limitUsd: budget.limitUsd,
    spentUsd: spent,
    fraction: spent / budget.limitUsd,
    period: budget.period,
    action: budget.action,
    periodStart: start.toISOString(),
    resetsAt: resetsAt ? resetsAt.toISOString() : null,
    exceeded: spent >= budget.limitUsd,
  };
}

/** A budget that refuses traffic, rather than one that only reports. */
export function isBlocking(status: BudgetStatus): boolean {
  return status.exceeded && status.action === "block";
}

/**
 * How many decimals a pair of amounts needs to both read as non-zero.
 *
 * Chosen from the SMALLER figure, not from each amount separately: formatting
 * them independently is what produced "$0.000106 of $0.000000", a message that
 * says a working cap is zero. Four decimals is right for ordinary money; a very
 * small cap gets enough decimals to be visible, up to a bound.
 */
function decimalsFor(...amounts: number[]): number {
  const smallest = amounts.filter((v) => v > 0).reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
  if (!Number.isFinite(smallest)) return 2;
  if (smallest >= 1) return 2;
  if (smallest >= 0.01) return 4;
  return Math.min(8, Math.max(4, Math.ceil(-Math.log10(smallest)) + 2));
}

/** Format a pair of USD amounts on one shared scale. */
export function usdPair(limit: number, spent: number): { limit: string; spent: string } {
  const decimals = decimalsFor(limit, spent);
  return { limit: `$${limit.toFixed(decimals)}`, spent: `$${spent.toFixed(decimals)}` };
}

/** Format one amount on its own scale. */
export function usd(amount: number): string {
  return usdPair(amount, 0).limit;
}

/** The message a refused caller sees. It names the cap and when it lifts. */
export function budgetMessage(status: BudgetStatus): string {
  const where =
    status.scope === "key"
      ? `this API key${status.label ? ` (${status.label})` : ""}`
      : status.scope === "user"
        ? "your account"
        : "this gateway";
  const reset = status.resetsAt
    ? ` It resets on ${new Date(status.resetsAt).toISOString().slice(0, 10)} (server time).`
    : " It has no reset; an operator must raise it.";
  const money = usdPair(status.limitUsd, status.spentUsd);
  return `Spend limit reached for ${where}: ${money.spent} of ${money.limit} used for this ${status.period}.${reset}`;
}

/*
 * Instance budget, stored in `system_settings` rather than in the environment so
 * it can be changed while the gateway is running and is visible in the UI. The
 * env var is only a starting value for a fresh install.
 */
const INSTANCE_BUDGET_KEY = "budget.instance";

export async function getInstanceBudget(): Promise<Budget | null> {
  const row = await prisma.systemSetting.findUnique({ where: { key: INSTANCE_BUDGET_KEY } });
  return parseBudget(row?.value ?? null);
}

/**
 * Set or clear the instance budget.
 *
 * Returns the parsed value so the caller reports what was actually stored rather
 * than what was sent - a malformed limit is a no-op that must not look like a
 * successful save.
 */
export async function setInstanceBudget(stored: unknown): Promise<Budget | null> {
  if (stored == null) {
    await prisma.systemSetting.deleteMany({ where: { key: INSTANCE_BUDGET_KEY } });
    invalidateBudgetCache();
    return null;
  }
  const budget = parseBudget(stored);
  if (!budget) return null;
  await prisma.systemSetting.upsert({
    where: { key: INSTANCE_BUDGET_KEY },
    create: { key: INSTANCE_BUDGET_KEY, value: budget as unknown as object },
    update: { value: budget as unknown as object },
  });
  invalidateBudgetCache();
  return budget;
}

/** Every scope in one call, for the dashboard and for the request-path check. */
export async function budgetOverview(opts: {
  userId: string;
  gatewayKeyId?: string | null;
}): Promise<BudgetStatus[]> {
  const [key, user, instance] = await Promise.all([
    opts.gatewayKeyId
      ? prisma.gatewayKey.findUnique({ where: { id: opts.gatewayKeyId }, select: { budget: true, name: true } })
      : Promise.resolve(null),
    prisma.user.findUnique({ where: { id: opts.userId }, select: { budget: true, email: true } }),
    getInstanceBudget(),
  ]);

  const statuses: BudgetStatus[] = [];
  const keyBudget = parseBudget(key?.budget ?? null);
  if (keyBudget) statuses.push(await evaluateBudget("key", opts.gatewayKeyId ?? undefined, keyBudget, key?.name));
  const userBudget = parseBudget(user?.budget ?? null);
  if (userBudget) statuses.push(await evaluateBudget("user", opts.userId, userBudget, user?.email));
  if (instance) statuses.push(await evaluateBudget("instance", undefined, instance, "Instance"));
  return statuses;
}

/*
 * Instance budget cache for the REQUEST PATH.
 *
 * The dashboard can afford three queries; every request cannot. `requireCaller`
 * already holds the caller's own budget and their key's budget (both come free with
 * the rows it fetches to authenticate), so the only missing piece is the instance
 * one - one small row, cached briefly and invalidated on write.
 */
let instanceCache: { budget: Budget | null; at: number } | null = null;

export async function getInstanceBudgetCached(): Promise<Budget | null> {
  if (instanceCache && Date.now() - instanceCache.at < TTL_MS) return instanceCache.budget;
  const budget = await getInstanceBudget();
  instanceCache = { budget, at: Date.now() };
  return budget;
}

/**
 * Evaluate the scopes that apply to a request from rows the caller already has.
 *
 * Taking the budget values as arguments rather than re-reading them is the whole
 * point: authentication has already fetched the key row and the user row, and a
 * policy check that re-queries what it was just handed is a cost paid on every
 * request to learn nothing.
 */
export async function evaluateBudgetsFor(opts: {
  userId: string;
  gatewayKeyId?: string | null;
  /** Raw `GatewayKey.budget` from the row used to authenticate. */
  keyBudget: unknown;
  /** Raw `User.budget` from the row used to authenticate. */
  userBudget: unknown;
  keyLabel?: string | null;
  userLabel?: string | null;
}): Promise<BudgetStatus[]> {
  const statuses: BudgetStatus[] = [];
  const key = parseBudget(opts.keyBudget);
  const user = parseBudget(opts.userBudget);
  const instance = await getInstanceBudgetCached();

  if (key) statuses.push(await evaluateBudget("key", opts.gatewayKeyId ?? undefined, key, opts.keyLabel ?? undefined));
  if (user) statuses.push(await evaluateBudget("user", opts.userId, user, opts.userLabel ?? undefined));
  if (instance) statuses.push(await evaluateBudget("instance", undefined, instance, "Instance"));
  return statuses;
}
