/**
 * Adds models.dev ids only for providers whose `/models` omits resold vendors
 * (Mistral: DeepSeek/GLM/Zai). Account-scoped providers are excluded: their
 * fetched catalogue is the entitlement list, and tools such as `priceFor`
 * still use models.dev for pricing every id the provider actually returns.
 */
import { prisma } from "./prisma.js";
import { catalogueIncludesModelsDevIds } from "@waypoint/adapters";
import { PROVIDER_MAP } from "./pricing.js";

/**
 * Mutates `byProvider` in place: waypoint provider -> the set of ids the catalogue may list.
 * Only providers that explicitly resell models.dev ids are extended.
 */
export async function addCatalogModelIds(byProvider: Map<string, Set<string>>): Promise<void> {
  const extending = [...byProvider.keys()].filter(catalogueIncludesModelsDevIds);
  if (extending.length === 0) return;
  const rows = await prisma.modelPrice.findMany({ select: { provider: true, model: true } });
  const byCatalogProvider = new Map<string, string[]>();
  for (const row of rows) {
    const list = byCatalogProvider.get(row.provider) ?? [];
    list.push(row.model);
    byCatalogProvider.set(row.provider, list);
  }
  for (const provider of extending) {
    const ids = byProvider.get(provider)!;
    const mapped = PROVIDER_MAP[provider];
    if (!mapped) continue;
    for (const id of byCatalogProvider.get(mapped) ?? []) ids.add(id);
  }
}
