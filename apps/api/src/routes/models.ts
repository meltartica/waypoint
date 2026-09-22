import { Hono } from "hono";
import { gatewayKeyMiddleware } from "../middleware/gateway-key.js";
import { prisma } from "../services/prisma.js";
import { PROVIDER_MAP } from "../services/pricing.js";

export const modelsRoutes = new Hono();

// GET /v1/models — OpenAI-compatible model listing.
//
// Sourced from the model lists the key owner has synced onto their active
// accounts, so it only advertises models the gateway can actually route. Each
// entry's `id` is the exact string to pass back to /v1/chat/completions.
modelsRoutes.get("/models", gatewayKeyMiddleware, async (c) => {
  const { userId, allowedModels } = c.get("gatewayKey") as {
    userId: string;
    allowedModels: unknown;
  };

  const accounts = await prisma.account.findMany({
    where: { userId, active: true },
    select: { provider: true, models: true },
  });

  // provider -> set of model ids, deduped across a provider's accounts
  const byProvider = new Map<string, Set<string>>();
  for (const account of accounts) {
    const list = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    const set = byProvider.get(account.provider) ?? new Set<string>();
    for (const model of list) {
      if (typeof model === "string" && model.length > 0) set.add(model);
    }
    byProvider.set(account.provider, set);
  }

  // A key restricted to specific models only sees those.
  const allow =
    allowedModels === "all" || !Array.isArray(allowedModels)
      ? null
      : new Set(allowedModels as string[]);

  const entries: { id: string; provider: string }[] = [];
  for (const [provider, models] of byProvider) {
    for (const id of models) {
      if (allow && !allow.has(id)) continue;
      entries.push({ id, provider });
    }
  }

  entries.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  // Attach catalog names/pricing where models.dev knows the model.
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

  const data = entries.map((entry) => {
    const mapped = PROVIDER_MAP[entry.provider] ?? entry.provider;
    const price = priceIndex.get(`${mapped}:${entry.id}`);

    return {
      id: entry.id,
      object: "model" as const,
      created,
      owned_by: entry.provider,
      // Extensions beyond the OpenAI schema.
      ...(price?.name ? { name: price.name } : {}),
      ...(price
        ? {
            pricing: {
              prompt: String(price.input),
              completion: String(price.output),
              cache_read: String(price.cacheRead),
              cache_write: String(price.cacheWrite),
            },
          }
        : {}),
    };
  });

  return c.json({ object: "list", data });
});
