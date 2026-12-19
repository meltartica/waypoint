import { prisma } from "./prisma.js";
import { hiddenKeys, type VisibilityFilter } from "./model-visibility.js";
import { addCatalogModelIds } from "./catalog-model-ids.js";
import { dropNativeProviderCache } from "./native-providers.js";
import { PROVIDER_MAP, waypointProvidersFor } from "./pricing.js";
import {
  publishCatalogInvalidation,
  startCatalogInvalidationListener,
} from "./redis.js";

/*
 * A short-lived cache, because this listing is expensive and shared.
 *
 * Building it costs three queries, one of which is an `OR` with a branch per
 * routable model, and the result carries each model's whole models.dev config, so
 * the built array is around a megabyte. Every listing surface hits the same
 * function and the answer is identical for every caller, so rebuilding it per
 * request is pure duplicated work.
 *
 * Two things it deliberately is NOT:
 *
 * - **Not a long TTL.** Adding an account or finishing a sync should show up
 *   immediately, and a listing a person is looking at must not disagree with the
 *   switch they just flipped. The writes that a user is watching (`/models/toggle`,
 *   a model sync, a price sync) call `invalidateModelCatalog()` explicitly; the TTL
 *   only bounds how long an account change can take to appear here.
 * - **Not on the chat path.** `/v1/chat/completions` routes from the account rows
 *   directly, so a stale catalog can never affect which provider serves a request.
 * - **Not local-only.** Every replica caches independently, so invalidations are
 *   broadcast over Redis when it is configured (`startModelCatalogSync`) and the
 *   TTL is what bounds staleness when it is not.
 *
 * Entries must be treated as immutable by callers. They are shared across every
 * response, so mutating one in place would corrupt the cache for everyone
 * (`buildModelCatalog` hands out a fresh array, but not fresh entry objects).
 */
const cached = new Map<VisibilityFilter, { entries: CatalogEntry[]; builtAt: number }>();
const inFlight = new Map<VisibilityFilter, Promise<CatalogEntry[]>>();
/** Bumped on invalidation, so a build that raced a write cannot win. */
let generation = 0;

/** Bumped by every invalidation so derived response caches can key on it. */
export function modelCatalogRevision(): number {
  return generation;
}

/** `0` disables the cache, which is also the escape hatch for a bug hunt. */
const CACHE_ENABLED = Number(process.env.MODEL_CATALOG_TTL_MS ?? 10_000) > 0;

/** The freshest build across every surface, for the diagnostics endpoint. */
function newestBuiltAt(): number | null {
  let newest: number | null = null;
  for (const entry of cached.values()) {
    if (newest === null || entry.builtAt > newest) newest = entry.builtAt;
  }
  return newest === null ? null : Date.now() - newest;
}

function catalogTtlMs(): number {
  const raw = Number(process.env.MODEL_CATALOG_TTL_MS ?? 10_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
}

/**
 * Start listening for invalidations published by other replicas. Called once from `index.ts`.
 */
export function startModelCatalogSync(): void {
  startCatalogInvalidationListener(() => dropCatalogCache("remote"));
}

/** Drop the cache after a write the user can see. */
export function invalidateModelCatalog(): void {
  dropCatalogCache("local");
  /*
   * And tell the other replicas, because with more than one api container the
   * replica that served the write is not necessarily the one that serves the
   * next read. Without this, a model switched off in the dashboard could still be
   * advertised by another replica for up to MODEL_CATALOG_TTL_MS.
   *
   * The local drop above happens first and unconditionally: the publish is
   * best-effort and must not be able to delay or break the caller's write.
   */
  publishCatalogInvalidation();
}

let localInvalidations = 0;
let remoteInvalidations = 0;

/**
 * The local half of invalidation, shared with the cross-replica listener.
 *
 * Counted by source because the two failures look identical from the outside and
 * need opposite fixes: a catalog that will not refresh despite local writes is a
 * cache-generation bug, while one that will not refresh across replicas is a
 * Redis/subscription problem. `GET /healthz` reports both.
 */
function dropCatalogCache(source: "local" | "remote"): void {
  cached.clear();
  inFlight.clear();
  generation++;
  // The native-provider lookup reads the same snapshot, so it ages with it.
  dropNativeProviderCache();
  if (source === "local") localInvalidations++;
  else remoteInvalidations++;
}

/** Cache state for diagnostics. Counters only; no catalog contents. */
export function catalogCacheSnapshot(): {
  cached: boolean;
  ageMs: number | null;
  ttlMs: number;
  localInvalidations: number;
  remoteInvalidations: number;
} {
  return {
    cached: cached.size > 0,
    ageMs: newestBuiltAt(),
    ttlMs: catalogTtlMs(),
    localInvalidations,
    remoteInvalidations,
  };
}

/**
 * The single source for "what models can this gateway route".
 *
 * Every protocol's listing surface (OpenAI `/v1/models`, Anthropic, Gemini
 * `/v1beta/models`, Ollama `/api/tags`) builds from this so they cannot drift
 * apart. Sourced from the model lists synced onto **all active accounts**, deduped
 * per provider, and filtered to ids the catalog knows for that provider — an id
 * with no catalog entry cannot be priced or described.
 *
 * Entries the catalog has **no display name** for are also dropped. A sync
 * mirrors whatever the provider's `/models` returns, which includes ids that are
 * not real routable models (aliases, experiment placeholders); without a name
 * they cannot be shown to a person and must not be advertised or billed.
 */

export interface CatalogEntry {
  /** The exact string a caller sends back to an inference endpoint. */
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  /** Always present — an entry without a name is filtered out, never listed. */
  name: string;
  limit?: { context?: number; output?: number };
  context_length?: number;
  max_output_tokens?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: {
    prompt: string;
    completion: string;
    cache_read: string;
    cache_write: string;
  };
  /** Flattened numeric cost, for protocols that want numbers not strings. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  description?: string;
  family?: string;
  modalities?: unknown;
  config?: unknown;
  /**
   * The Waypoint provider serving this entry.
   *
   * Also in `owned_by`, which is the OpenAI spelling a client reads. This one exists
   * for the gateway's own consumers - the alias editor groups and filters by it - so
   * they do not have to know which field is the wire-format one.
   */
  provider?: string;
  /** Set only on the alias entries `/v1/models` appends. */
  waypoint_alias?: boolean;
  waypoint_target?: string;
  waypoint_provider?: string;
}

/**
 * The catalog for ONE set of listings.
 *
 * `surface` decides which disable markers apply, because a model can be switched off for the
 * chat picker without being switched off for `/v1/models` (see `model-visibility.ts`). `any`
 * returns everything - that is what the catalogue page reads, since it has to show a switched-off
 * model in order to switch it back on.
 *
 * Cached per surface: the three variants differ only in one filter, and sharing one cache entry
 * would make whichever surface built first decide what the others see.
 */
export async function buildModelCatalog(opts?: {
  surface?: VisibilityFilter;
}): Promise<CatalogEntry[]> {
  const surface: VisibilityFilter = opts?.surface ?? "api";
  if (CACHE_ENABLED) {
    const hit = cached.get(surface);
    if (hit && Date.now() - hit.builtAt < catalogTtlMs()) return [...hit.entries];
    /*
     * A concurrent miss shares one build. Without this, a cold cache under the
     * load this cache exists for turns N simultaneous requests into N identical
     * builds — each one a query with a 100-branch OR plus ~1 MB of JSON that
     * still has to be deserialized. The cache would then make the spike WORSE
     * than no cache at all.
     */
    if (!inFlight.has(surface)) {
      const generationAtStart = generation;
      const build = buildModelCatalogUncached(surface);
      inFlight.set(
        surface,
        build
          .then((entries) => {
            // A write that landed while this build ran must win: caching our
            // now-stale result would serve a disabled model as enabled.
            if (generation === generationAtStart) cached.set(surface, { entries, builtAt: Date.now() });
            return entries;
          })
          .finally(() => {
            inFlight.delete(surface);
          }),
      );
    }
    return [...(await inFlight.get(surface)!)];
  }
  return buildModelCatalogUncached(surface);
}

async function buildModelCatalogUncached(surface: VisibilityFilter): Promise<CatalogEntry[]> {
  const accounts = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true, models: true },
  });

  // Models switched off for THIS surface are dropped here, because this builder is what every
  // listing reads. `model-visibility.ts` owns what "off" means per surface; a marker row only
  // records it, so the default is everything on.
  const disabledKeys = await hiddenKeys(surface);

  // provider -> set of model ids, deduped across every account of that provider
  const byProvider = new Map<string, Set<string>>();
  for (const account of accounts) {
    const list = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    const set = byProvider.get(account.provider) ?? new Set<string>();
    for (const model of list) {
      // Skip ids that are not strings, and skip entries that carry no display
      // name — the sync mirrors whatever the provider's /models returns, and ids
      // the catalog has no name for are placeholders it cannot price, describe
      // or route meaningfully.
      if (typeof model !== "string" || model.length === 0) continue;
      set.add(model);
    }
    byProvider.set(account.provider, set);
  }

  // Only Mistral (resold DeepSeek/GLM ids its `/models` omits) extends from models.dev;
  // account-scoped providers like Codex/Zen/Go keep only their fetched entitlement list.
  await addCatalogModelIds(byProvider);

  const wanted: { id: string; provider: string }[] = [];
  for (const [provider, models] of byProvider) {
    for (const id of models) wanted.push({ id, provider });
  }
  wanted.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  if (wanted.length === 0) return [];

  const prices = await prisma.modelPrice.findMany({
    where: {
      OR: wanted.map((e) => ({
        provider: PROVIDER_MAP[e.provider] ?? e.provider,
        model: e.id,
      })),
    },
  });
  const priceIndex = new Map(prices.map((p) => [`${p.provider}:${p.model}`, p]));

  const created = Math.floor(Date.now() / 1000);

  const entries: CatalogEntry[] = [];
  for (const entry of wanted) {
    const mapped = PROVIDER_MAP[entry.provider] ?? entry.provider;
    // Disabled is keyed by the gateway provider (what the dashboard shows), not
    // the models.dev id the price row is filed under.
    if (disabledKeys.has(`${entry.provider}:${entry.id}`)) continue;
    const price = priceIndex.get(`${mapped}:${entry.id}`);
    if (!price) continue;
    // An id with no display name is a placeholder: it cannot be shown to a
    // person, and pricing it would advertise a model nobody can identify.
    const name = typeof price.name === "string" ? price.name.trim() : "";
    if (!name) continue;

    // Capacity lives in the catalog config; lift it to the top level. Clients
    // discover limits by reading the listing entry and accept different
    // spellings, so expose every alias they probe for:
    //   pi-ai / DSH : contextWindow|context_window|context_length|
    //                 max_input_tokens|limit.context
    //                 maxOutputTokens|max_output_tokens|maxTokens|
    //                 max_tokens|limit.output
    //   ZCode       : contextWindow / maxOutputTokens
    //   OpenRouter  : context_length / top_provider.max_completion_tokens
    // Values must be real JSON numbers — these consumers require Number.isInteger,
    // so a stringified limit silently fails and the model ends up with no limit.
    const config = (price.config ?? null) as {
      limit?: { context?: unknown; output?: unknown };
      description?: unknown;
      family?: unknown;
      modalities?: unknown;
    } | null;

    const contextLimit =
      typeof config?.limit?.context === "number" ? config.limit.context : undefined;
    const outputLimit =
      typeof config?.limit?.output === "number" ? config.limit.output : undefined;

    entries.push({
      id: entry.id,
      object: "model",
      created,
      owned_by: entry.provider,
      // The same value, for the gateway's own consumers rather than the wire format.
      provider: entry.provider,
      name,
      ...(typeof config?.description === "string" ? { description: config.description } : {}),
      ...(typeof config?.family === "string" ? { family: config.family } : {}),
      ...(config?.modalities ? { modalities: config.modalities } : {}),
      pricing: {
        prompt: String(price.input),
        completion: String(price.output),
        cache_read: String(price.cacheRead),
        cache_write: String(price.cacheWrite),
      },
      cost: {
        input: price.input,
        output: price.output,
        cacheRead: price.cacheRead,
        cacheWrite: price.cacheWrite,
      },
      ...(contextLimit !== undefined || outputLimit !== undefined
        ? { limit: { context: contextLimit, output: outputLimit } }
        : {}),
      ...(contextLimit !== undefined
        ? { context_length: contextLimit, contextWindow: contextLimit }
        : {}),
      ...(outputLimit !== undefined
        ? { max_output_tokens: outputLimit, maxOutputTokens: outputLimit }
        : {}),
      ...(price.config ? { config: price.config } : {}),
    });
  }

  return entries;
}
