import { prisma } from "./prisma.js";
import { PROVIDER_MAP } from "./pricing.js";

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
}

export async function buildModelCatalog(): Promise<CatalogEntry[]> {
  const accounts = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true, models: true },
  });

  // Models switched off in the dashboard are removed from every listing surface
  // at once, because this builder is what /v1/models, the protocol listings and
  // the dashboard pickers all read. `DisabledModel` stores disable markers only,
  // so the default is everything on.
  const disabled = await prisma.disabledModel.findMany({
    select: { provider: true, model: true },
  });
  const disabledKeys = new Set(disabled.map((d) => `${d.provider}:${d.model}`));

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
