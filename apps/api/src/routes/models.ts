import { Hono } from "hono";
import { prisma } from "../services/prisma.js";
import { PROVIDER_MAP } from "../services/pricing.js";

export const modelsRoutes = new Hono();

// GET /v1/models — OpenAI-compatible model listing.
//
// Public by design: it advertises the models the gateway can route, which is the
// same set for every caller. Sourced from the model lists synced onto *all*
// active accounts, deduped per provider. Each entry's `id` is the exact string
// to pass back to /v1/chat/completions.
modelsRoutes.get("/models", async (c) => {
  const accounts = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true, models: true },
  });

  // provider -> set of model ids, deduped across every account of that provider
  const byProvider = new Map<string, Set<string>>();
  for (const account of accounts) {
    const list = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    const set = byProvider.get(account.provider) ?? new Set<string>();
    for (const model of list) {
      if (typeof model === "string" && model.length > 0) set.add(model);
    }
    byProvider.set(account.provider, set);
  }

  const entries: { id: string; provider: string }[] = [];
  for (const [provider, models] of byProvider) {
    for (const id of models) entries.push({ id, provider });
  }

  entries.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  // Only advertise models the catalog knows for that provider. An id with no
  // catalog entry for its provider cannot be priced or described, so surfacing
  // it produced a bare, misleading entry (e.g. a legacy alias whose id exists in
  // models.dev only under a different provider).
  const prices = entries.length
    ? await prisma.modelPrice.findMany({
        where: {
          OR: entries.map((e) => ({
            provider: PROVIDER_MAP[e.provider] ?? e.provider,
            model: e.id,
          })),
        },
      })
    : [];
  const priceIndex = new Map(prices.map((p) => [`${p.provider}:${p.model}`, p]));

  const created = Math.floor(Date.now() / 1000);

  const data = entries
    .map((entry) => {
      const mapped = PROVIDER_MAP[entry.provider] ?? entry.provider;
      const price = priceIndex.get(`${mapped}:${entry.id}`);
      if (!price) return null;

      // Context/output capacity, lifted out of the catalog config to the top
      // level. Clients discover limits by reading the listing entry, and they
      // accept different spellings, so expose every alias they probe for:
      //   pi-ai / DSH: contextWindow|context_window|context_length|
      //                max_input_tokens|limit.context
      //                maxOutputTokens|max_output_tokens|maxTokens|
      //                max_tokens|limit.output
      // Each value must be a real JSON number — these clients reject strings.
      const config = (price.config ?? null) as { limit?: { context?: unknown; output?: unknown } } | null;
      const contextLimit =
        typeof config?.limit?.context === "number" ? config.limit.context : undefined;
      const outputLimit =
        typeof config?.limit?.output === "number" ? config.limit.output : undefined;

      return {
        id: entry.id,
        object: "model" as const,
        created,
        owned_by: entry.provider,
        // Extensions beyond the OpenAI schema. `pricing` flattens the cost
        // columns; `config` is the complete models.dev entry (description,
        // family, modalities, limit, reasoning options, …).
        ...(price.name ? { name: price.name } : {}),
        pricing: {
          prompt: String(price.input),
          completion: String(price.output),
          cache_read: String(price.cacheRead),
          cache_write: String(price.cacheWrite),
        },
        // models.dev shape.
        ...(contextLimit !== undefined || outputLimit !== undefined
          ? { limit: { context: contextLimit, output: outputLimit } }
          : {}),
        // OpenRouter-style aliases, also probed by pi-ai/DSH.
        ...(contextLimit !== undefined ? { context_length: contextLimit } : {}),
        ...(outputLimit !== undefined ? { max_output_tokens: outputLimit } : {}),
        ...(price.config ? { config: price.config } : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  return c.json({ object: "list", data });
});
