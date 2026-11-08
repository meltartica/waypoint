import { Hono } from "hono";
import { buildModelCatalog, type CatalogEntry } from "../services/model-catalog.js";
import { getAliases } from "../services/model-aliases.js";

export const modelsRoutes = new Hono();

// GET /v1/models — OpenAI-compatible model listing.
//
// Public by design: it advertises the models the gateway can route, which is the
// same set for every caller. Each entry's `id` is the exact string to pass back
// to /v1/chat/completions. Built from the shared catalog so every protocol's
// listing surface agrees.
modelsRoutes.get("/models", async (c) => {
  const catalog = await buildModelCatalog();

  /*
   * Aliases are LISTED here and only here.
   *
   * A client cannot use a name it cannot discover, and "so agents stop hardcoding
   * model ids" only works if the agent can see the alias. They are kept out of the
   * dashboard catalog (`buildModelCatalog`) because that catalog is also what
   * pricing, capability narrowing and the models page read - an alias in there would
   * be treated as a routable model with no price, and would appear as a second row
   * for the same thing.
   *
   * `owned_by: "waypoint"` and the explicit `waypoint_alias` extension make them
   * distinguishable from real models rather than looking like a provider's.
   */
  const aliases = (await getAliases()).filter((a) => a.enabled);
  const aliasEntries: CatalogEntry[] = aliases.map((alias) => {
    const target = catalog.find((entry) => entry.id === alias.target);
    return {
      // The alias name is what a client sends, so it is the `id`.
      id: alias.alias,
      object: "model",
      created: target?.created ?? 0,
      owned_by: "waypoint",
      name: alias.description ?? `${alias.alias} (${alias.target})`,
      description: alias.description ?? null,
      // Capacity and pricing are the TARGET's, so a client sizing a request sees the
      // real limits rather than nothing.
      limit: target?.limit,
      contextWindow: target?.contextWindow,
      maxOutputTokens: target?.maxOutputTokens,
      context_length: target?.context_length,
      max_output_tokens: target?.max_output_tokens,
      pricing: target?.pricing,
      waypoint_alias: true,
      waypoint_target: alias.target,
      ...(alias.provider ? { waypoint_provider: alias.provider } : {}),
    } as CatalogEntry;
  });

  return c.json({ object: "list", data: [...catalog, ...aliasEntries] });
});
