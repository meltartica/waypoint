/**
 * The model ids models.dev says a provider serves, unioned into the catalogue.
 *
 * A provider's own `/models` lists what it serves under its own brand; the ids it fronts for other
 * vendors never appear there. Mistral is the case that exposed it: 25 ids from `api.mistral.ai`
 * against 58 in models.dev's `mistral` provider, so `deepseek-v4-1-flash-1017`, `glm-5-2` and the
 * Qwen ids were routable upstream and absent from every list here - unlisted, unpickable, invisible.
 *
 * Union, not replace: the synced list is what the provider itself claims, and it stays first so a
 * fresh sync is never overruled by a stale snapshot. The price table is the only place those ids
 * exist, so it is also the join that keeps this honest - an id models.dev knows but has never priced
 * cannot be shown or costed, and `buildModelCatalog` filters it out downstream.
 */
import { prisma } from "./prisma.js";
import { PROVIDER_MAP } from "./pricing.js";

/**
 * Mutates `byProvider` in place: waypoint provider -> the set of ids the catalogue may list.
 *
 * Only providers that already have an ACTIVE account are extended - this is "what can we route to
 * now", not a list of every provider models.dev describes.
 */
export async function addCatalogModelIds(byProvider: Map<string, Set<string>>): Promise<void> {
  if (byProvider.size === 0) return;

  const rows = await prisma.modelPrice.findMany({ select: { provider: true, model: true } });
  const byCatalogProvider = new Map<string, string[]>();
  for (const row of rows) {
    const list = byCatalogProvider.get(row.provider) ?? [];
    list.push(row.model);
    byCatalogProvider.set(row.provider, list);
  }

  for (const [provider, ids] of byProvider) {
    const mapped = PROVIDER_MAP[provider];
    if (!mapped) continue;
    for (const id of byCatalogProvider.get(mapped) ?? []) ids.add(id);
  }
}
