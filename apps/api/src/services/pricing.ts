import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { catalogProviderRows, writeCatalogProviders } from "./catalog-providers.js";
import { PROVIDER_SPECS } from "@waypoint/adapters";

/**
 * Model pricing from models.dev (https://models.dev/api.json).
 *
 * All catalog values are USD per 1,000,000 tokens. Some entries carry
 * context-dependent `tiers` / `context_over_200k` pricing; only the base rate is
 * stored, so long-context calls are billed at the base rate (a known,
 * deliberate simplification).
 */

/**
 * `?type=all`, not the bare endpoint.
 *
 * models.dev omits SPECIALISED model types from the default catalogue - embedding, rerank, image,
 * audio - and the site offers them behind this parameter. A model this gateway routes but the
 * snapshot has never heard of is exactly the "no catalog entry" state that reads as a code bug: it
 * is unpriceable, so `syncPrices` skips it, so it never becomes routable. Asking for everything is
 * the same one request, just complete.
 */
const CATALOG_URL = "https://models.dev/api.json?type=all";

/**
 * Waypoint provider -> models.dev provider id, calibrated against the live
 * catalog (223 providers). `null` means the provider is not in the catalog, so
 * its requests are recorded as unpriced.
 *
 * Exported so /v1/models and usage aggregation can map a request's provider to
 * the catalog entry holding its display name.
 */
export const PROVIDER_MAP: Record<string, string | null> = Object.fromEntries(
  PROVIDER_SPECS.map((spec) => [spec.id, spec.modelsDevId]),
);

/**
 * Derived, not hand-maintained. `codex` and `openai` both bill as models.dev's
 * `openai`, so the reverse index is many-to-one and must be a
 * `Map<string, string[]>`: an inverted object keeps only whichever came last,
 * which once made a model served by the real OpenAI account resolve to Codex,
 * the one provider that could not serve it.
 */


/**
 * models.dev provider id -> EVERY Waypoint provider that bills through it.
 *
 * A `Map<string, string[]>` and not the obvious single-value reverse map, because
 * the mapping is **many-to-one**: both `openai` and `codex` bill as models.dev's
 * `openai`. An inverted object keeps only whichever came last in `PROVIDER_MAP`, so
 * a lookup for an OpenAI-priced model answered `codex` and silently hid the real
 * OpenAI account, so a model served by the real `openai` account resolved to the one
 * provider that could not serve it.
 */
export const WAYPOINT_PROVIDERS_BY_MODELS_DEV: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [waypoint, modelsDev] of Object.entries(PROVIDER_MAP)) {
    // `custom` and `deepseek_web` map to null: they have no catalog entry, so they
    // cannot be reached by a catalog lookup.
    if (!modelsDev) continue;
    const list = map.get(modelsDev) ?? [];
    list.push(waypoint);
    map.set(modelsDev, list);
  }
  return map;
})();

/** Every Waypoint provider a models.dev provider id can belong to. */
export function waypointProvidersFor(modelsDevProvider: string): string[] {
  return WAYPOINT_PROVIDERS_BY_MODELS_DEV.get(modelsDevProvider) ?? [modelsDevProvider];
}

/**
 * Providers whose reported input tokens ALREADY include cached tokens (OpenAI
 * family). For these, cached tokens must be subtracted before charging the
 * input rate or the cached portion is billed twice. Anthropic-family providers
 * report cache reads separately from `input_tokens`.
 */
const CACHE_INSIDE_INPUT = new Set([
  "openai",
  "deepseek",
  "groq",
  "mistral",
  "xiaomi_mimo",
  "opencode_zen",
  "opencode_go",
  "github_copilot",
]);

export interface PriceRow {
  provider: string;
  model: string;
  name?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The complete models.dev entry, when synced from the catalog. */
  config?: Prisma.InputJsonValue | null;
}

export interface SyncReport {
  /** Providers written to the catalogue, which is what the Providers page lists. */
  providers: number;
  fetchedProviders: number;
  fetchedModels: number;
  pricedModels: number;
  skippedUnpriced: number;
  upserted: number;
  coverage: { waypoint: string; modelsDev: string | null; models: number }[];
  syncedAt: string;
}

/**
 * models.dev model entry. Only `name` and `cost` are read for the flattened
 * columns; the whole object is persisted to `ModelPrice.config` so no catalog
 * field (description, family, modalities, limit, reasoning options, …) is lost.
 */
interface CatalogModel {
  name?: string;
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  } | null;
  [key: string]: unknown;
}

interface CatalogProvider {
  name?: string;
  /** The documented base URL, when models.dev knows one (many ship only an SDK). */
  api?: string;
  doc?: string;
  npm?: string;
  env?: unknown;
  models?: Record<string, CatalogModel>;
}

export async function syncPrices(): Promise<SyncReport> {
  const res = await fetch(CATALOG_URL);
  if (!res.ok) {
    throw new Error(`models.dev responded ${res.status} ${res.statusText}`);
  }
  const catalog = (await res.json()) as Record<string, CatalogProvider>;

  // Provider metadata from the same payload, written by `catalog-providers.ts` below.
  const providers = catalogProviderRows(catalog);

  const coverage: SyncReport["coverage"] = [];
  /** Rows always carry a catalog entry, so `config` is never null in the write path. */
  const rows: (Omit<PriceRow, "config"> & { config: Prisma.InputJsonValue; source: string })[] = [];
  let fetchedModels = 0;
  let skippedUnpriced = 0;
  // Two Waypoint providers can share one catalog entry (OpenAI Codex bills as
  // `openai`), and price rows are keyed `(modelsDevProvider, model)`, so a
  // duplicate mapping would upsert the same rows twice. Keyed on the row's own
  // provider so the second mapping is skipped rather than re-reported.
  const emitted = new Set<string>();

  for (const [waypoint, modelsDev] of Object.entries(PROVIDER_MAP)) {
    if (!modelsDev) {
      coverage.push({ waypoint, modelsDev: null, models: 0 });
      continue;
    }
    const provider = catalog[modelsDev];
    if (!provider) {
      // Catalog drift: the mapped provider id disappeared.
      coverage.push({ waypoint, modelsDev, models: 0 });
      continue;
    }

    let count = 0;
    for (const [modelId, entry] of Object.entries(provider.models ?? {})) {
      fetchedModels++;
      const cost = entry.cost;
      if (!cost || cost.input === undefined || cost.output === undefined) {
        // models.dev omits `cost` for unpriced/free entries.
        skippedUnpriced++;
        continue;
      }
      const key = `${modelsDev}:${modelId}`;
      if (emitted.has(key)) {
        count++;
        continue;
      }
      emitted.add(key);
      rows.push({
        provider: modelsDev,
        model: modelId,
        name: entry.name ?? null,
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cache_read ?? 0,
        cacheWrite: cost.cache_write ?? 0,
        // Keep the complete catalog entry, minus nothing.
        config: entry as unknown as Prisma.InputJsonValue,
        source: "models.dev",
      });
      count++;
    }
    coverage.push({ waypoint, modelsDev, models: count });
  }

  // Upsert in chunks to keep the round trips bounded.
  let upserted = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    await prisma.$transaction(
      chunk.map((row) =>
        prisma.modelPrice.upsert({
          where: { provider_model: { provider: row.provider, model: row.model } },
          update: {
            name: row.name,
            input: row.input,
            output: row.output,
            cacheRead: row.cacheRead,
            cacheWrite: row.cacheWrite,
            config: row.config,
            source: row.source,
          },
          create: row,
        }),
      ),
    );
    upserted += chunk.length;
  }

  await writeCatalogProviders(providers);

  return {
    providers: providers.length,
    fetchedProviders: Object.keys(catalog).length,
    fetchedModels,
    pricedModels: rows.length,
    skippedUnpriced,
    upserted,
    coverage,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * Resolve a price for a routed request.
 *
 * Precedence: exact `provider + model`, then the bare model id after the last
 * "/" because catalog ids are inconsistently scoped (`claude-sonnet-4-6` for the
 * opencode provider vs `subconscious/glm-5.2` elsewhere).
 */
export async function priceFor(provider: string, model: string): Promise<PriceRow | null> {
  const modelsDev = PROVIDER_MAP[provider];
  if (!modelsDev) return null;

  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;

  const exact = await prisma.modelPrice.findUnique({
    where: { provider_model: { provider: modelsDev, model } },
  });
  if (exact) return exact;

  if (bare !== model) {
    const stripped = await prisma.modelPrice.findUnique({
      where: { provider_model: { provider: modelsDev, model: bare } },
    });
    if (stripped) return stripped;
  }

  return null;
}

/**
 * Cost a request from a resolved price.
 *
 * A missing price is never guessed: the request is recorded at cost 0 and
 * flagged unpriced so aggregates only ever sum real prices.
 */
export function computeCost(
  price: PriceRow | null,
  provider: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
): { cost: number; unpriced: boolean } {
  if (!price) return { cost: 0, unpriced: true };

  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;

  const billedInput = CACHE_INSIDE_INPUT.has(provider)
    ? Math.max(0, usage.inputTokens - cacheRead)
    : usage.inputTokens;

  const cost =
    (billedInput * price.input +
      usage.outputTokens * price.output +
      cacheRead * price.cacheRead +
      cacheWrite * price.cacheWrite) /
    1_000_000;

  return { cost, unpriced: false };
}


