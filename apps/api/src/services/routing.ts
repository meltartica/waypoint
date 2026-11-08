/**
 * Routing configuration: how the pool of capable accounts is turned into an order.
 *
 * Everything here used to be hardcoded in `provider.ts` — `strategy: "round_robin"`
 * and `maxRetries: 2`, decided at the call site. Two consequences:
 *
 *  - **`Account.priority` was effectively decorative.** The account dialog has
 *    offered "1 = most important" all along, and only the `priority` strategy reads
 *    it, which nothing ever selected. A setting that cannot take effect is the same
 *    bug class as the switches fixed in Tier 0.
 *  - **`cost_optimized` and `latency_optimized` existed as names only.** The
 *    router's `cost_optimized` case just filtered the pool (with a comment saying
 *    the real implementation would use pricing data) and `latency_optimized` sorted
 *    by `lastUsedAt`, which orders by *when* an account was last used rather than by
 *    how fast it is.
 *
 * ## Why every non-round-robin choice is expressed as `Account.priority`
 *
 * `orderAccounts` rotates the array under `round_robin`, so a preference expressed
 * as array order is destroyed on most calls (the trap already recorded for
 * `capableAccounts`). Under the `priority` strategy the router groups by priority
 * and rotates only WITHIN a group, so assigning priorities is the one ordering
 * rotation cannot defeat — and it is already how `autoResolve` prefers a model's
 * native provider.
 *
 * ## Ties deliberately share a priority
 *
 * A distinct rank per account would make selection deterministic, which for
 * "cheapest first" is right but also means the whole pool's traffic lands on one
 * account when two are equally cheap. Equal cost, or latency within one bucket,
 * therefore share a level and the router rotates between them.
 */
import { prisma } from "./prisma.js";
import { settingMs, settingNumber } from "./instance-settings.js";
import { PROVIDER_MAP } from "./pricing.js";

export type RoutingStrategy = "round_robin" | "priority" | "cost_optimized" | "latency_optimized";

export interface RoutingSettings {
  strategy: RoutingStrategy;
  /** Retries WITHIN one account on a transient error. Accounts tried is the pool. */
  maxRetries: number;
}

export const ROUTING_STRATEGIES: { value: RoutingStrategy; label: string; description: string }[] = [
  {
    value: "round_robin",
    label: "Round robin (default)",
    description:
      "Spread requests across every capable account in turn, ignoring priority. This is what the gateway has always done, so it is the default: turning on a different strategy should be a decision, not something that happens on upgrade.",
  },
  {
    value: "priority",
    label: "Account priority",
    description:
      "Try the lowest priority number first, then the next. Accounts that share a number are used in turn, and an account that was never given one counts as 0. Note that accounts edited through the dialog may carry a 1 from its default field value.",
  },
  {
    value: "cost_optimized",
    label: "Cheapest first",
    description:
      "Order by the model's list price for each provider, cheapest first. Prices come from the synced models.dev catalog, so a provider with no price for the model sorts last.",
  },
  {
    value: "latency_optimized",
    label: "Fastest first",
    description:
      "Order by the average successful latency each provider has actually shown over the last 24 hours. Providers with no recent measurements sort last.",
  },
];

const STRATEGY_VALUES = ROUTING_STRATEGIES.map((s) => s.value);

/**
 * The default preserves the behaviour that existed before this was configurable.
 *
 * `priority` was the tempting default - it degenerates to round robin when every
 * account shares a level, so it looked free - but it is NOT free on real data:
 * accounts edited through the dialog carry `priority: 1` from that field's default,
 * while untouched accounts carry the column default of 0, so selecting it would
 * have quietly reordered traffic for anyone with a mixture. A routing change should
 * be something an operator chooses and can see on this page.
 */
export const DEFAULT_ROUTING: RoutingSettings = { strategy: "round_robin", maxRetries: 2 };

const SETTING_KEY = "routing.instance";
const MAX_RETRIES_LIMIT = 5;

/** Malformed stored values fall back per field rather than resetting everything. */
export function parseRoutingSettings(stored: unknown): RoutingSettings {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return DEFAULT_ROUTING;
  const raw = stored as Record<string, unknown>;
  const strategy =
    typeof raw.strategy === "string" && (STRATEGY_VALUES as string[]).includes(raw.strategy)
      ? (raw.strategy as RoutingStrategy)
      : DEFAULT_ROUTING.strategy;
  const retries = Number(raw.maxRetries);
  const maxRetries =
    Number.isInteger(retries) && retries >= 0 && retries <= MAX_RETRIES_LIMIT
      ? retries
      : DEFAULT_ROUTING.maxRetries;
  return { strategy, maxRetries };
}

/*
 * Cached because this is read on every request and changes only when an operator
 * saves it. The TTL is a backstop for the multi-replica case, where a save lands on
 * a different process than the one serving a request; the writer also invalidates
 * its own entry so its next request uses what it just saved.
 */
const TTL_MS = Number(process.env.ROUTING_SETTINGS_TTL_MS ?? 10_000);
let cached: { settings: RoutingSettings; at: number } | null = null;

export function invalidateRoutingSettings(): void {
  cached = null;
  costCache = new Map();
  latencyCache = null;
}

export async function getRoutingSettings(): Promise<RoutingSettings> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.settings;
  const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  const settings = parseRoutingSettings(row?.value ?? null);
  cached = { settings, at: Date.now() };
  return settings;
}

export async function setRoutingSettings(stored: unknown): Promise<RoutingSettings> {
  const settings = parseRoutingSettings(stored);
  await prisma.systemSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value: settings as unknown as object },
    update: { value: settings as unknown as object },
  });
  invalidateRoutingSettings();
  return settings;
}

/*
 * Price per provider for one model.
 *
 * `ModelPrice` is keyed by the models.dev provider id, so the waypoint id has to be
 * mapped the same way the pricing code does. Cached per model: the chat path reads
 * it, and it changes only when prices sync.
 */
let costCache = new Map<string, Map<string, number>>();

async function pricesForModel(model: string): Promise<Map<string, number>> {
  const hit = costCache.get(model);
  if (hit) return hit;

  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const rows = await prisma.modelPrice.findMany({
    where: { model: { in: bare === model ? [model] : [model, bare] } },
    select: { provider: true, model: true, input: true, output: true },
  });

  const byProvider = new Map<string, number>();
  for (const row of rows) {
    const waypointProvider = reverseMap(row.provider);
    // `input + output` as the comparable: a single number that orders providers
    // for the same model, which is all an ordering needs. It is a list price, not
    // a measured cost, and the UI says so.
    const total = row.input + row.output;
    // Keep the cheapest row when a provider has several spellings of one model.
    const existing = byProvider.get(waypointProvider);
    if (existing === undefined || total < existing) byProvider.set(waypointProvider, total);
  }

  if (costCache.size >= 500) costCache = new Map();
  costCache.set(model, byProvider);
  return byProvider;
}

const REVERSE_PROVIDER_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(PROVIDER_MAP).map(([waypoint, modelsDev]) => [modelsDev, waypoint]),
);

function reverseMap(modelsDevProvider: string): string {
  return REVERSE_PROVIDER_MAP[modelsDevProvider] ?? modelsDevProvider;
}

/*
 * Measured latency per provider.
 *
 * Only SUCCESSFUL requests count: a provider that fails fast is not fast. Grouped
 * by provider rather than by account so one number covers every account of it.
 */
let latencyCache: { at: number; byProvider: Map<string, number> } | null = null;
const LATENCY_TTL_MS = () => settingMs("routing.latencyTtlMs", 60_000);

async function latencyByProvider(): Promise<Map<string, number>> {
  if (latencyCache && Date.now() - latencyCache.at < LATENCY_TTL_MS()) return latencyCache.byProvider;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<{ provider: string; avg: number }[]>`
    SELECT provider, avg(latency_ms)::float8 AS avg
    FROM requests
    WHERE timestamp >= ${since} AND status = 'success' AND latency_ms IS NOT NULL
    GROUP BY provider
  `;
  latencyCache = { at: Date.now(), byProvider: new Map(rows.map((r) => [r.provider, Number(r.avg)])) };
  return latencyCache.byProvider;
}

/**
 * Turn values into 1-based priority levels, with equal values sharing a level.
 *
 * Shared levels are what keeps the load spread: the router rotates within a group,
 * so two accounts that cost the same are used alternately rather than one being
 * pinned. `bucket` rounds the value first, so latency that differs by a few
 * milliseconds is treated as equal.
 */
export function levelsFromValues(values: (number | null)[], bucket: number): number[] {
  const known = values.filter((v): v is number => v !== null).map((v) => Math.round(v / bucket));
  const distinct = [...new Set(known)].sort((a, b) => a - b);
  return values.map((v) => {
    // An account with no measurement sorts last: unmeasured is not a claim of good.
    if (v === null) return distinct.length + 1;
    return distinct.indexOf(Math.round(v / bucket)) + 1;
  });
}

/**
 * Apply priority levels, with the caller's native preference as the outer level.
 *
 * Pure and exported so the ordering rules can be tested without arranging a
 * database: the values (`levels`) are what differ per strategy, and this is what
 * every strategy does with them.
 */
export function assignPriorities<T extends { provider: string; priority?: number }>(
  accounts: T[],
  levels: number[],
  native: Set<string>,
  preferNative: boolean,
): T[] {
  return accounts.map((account, i) => {
    const base = levels[i] ?? 0;
    /*
     * A large offset keeps the native/non-native split above every cost or latency
     * level. A caller who asked for the model's own provider must not be quietly
     * sent elsewhere because another provider is a cent cheaper.
     */
    const priority = preferNative ? (native.has(account.provider) ? 1000 : 2000) + base : base;
    return { ...account, priority };
  });
}

export interface RoutingPlan<T> {
  accounts: T[];
  strategy: "round_robin" | "priority";
  settings: RoutingSettings;
}

/**
 * Decide the order, and which router strategy expresses it.
 *
 * `native` is the caller-level `autoResolve` preference. It is applied as the
 * OUTERMOST level (a large offset) so it always wins over cost or latency: a
 * caller who asked for the model's own provider should not be quietly sent
 * elsewhere because another provider is a cent cheaper.
 */
export async function planRouting<T extends { provider: string; priority?: number }>(
  accounts: T[],
  opts: { model: string; native?: Set<string> },
): Promise<RoutingPlan<T>> {
  const settings = await getRoutingSettings();
  const native = opts.native ?? new Set<string>();
  const preferNative = native.size > 0 && accounts.some((a) => native.has(a.provider)) &&
    accounts.some((a) => !native.has(a.provider));

  // Round robin genuinely ignores priority, so there is nothing to assign.
  if (settings.strategy === "round_robin" && !preferNative) {
    return { accounts, strategy: "round_robin", settings };
  }

  let levels: number[] | null = null;
  if (settings.strategy === "cost_optimized") {
    const prices = await pricesForModel(opts.model);
    levels = levelsFromValues(
      accounts.map((a) => prices.get(a.provider) ?? null),
      // 1e-9: prices are floats, and two providers charging the same rate should tie.
      1e-9,
    );
  } else if (settings.strategy === "latency_optimized") {
    const latencies = await latencyByProvider();
    levels = levelsFromValues(
      accounts.map((a) => latencies.get(a.provider) ?? null),
      // 250ms buckets: requests vary far more than that run to run, and treating
      // 1.20s and 1.22s as different levels would pin every request to one account.
      250,
    );
  } else {
    // `priority` (and the autoResolve case on top of it) uses the STORED priority,
    // unmodified, so an operator's explicit numbering is honoured exactly.
    levels = accounts.map((a) => a.priority ?? 0);
  }

  const assigned = assignPriorities(accounts, levels, native, preferNative);
  return { accounts: assigned, strategy: "priority", settings };
}
