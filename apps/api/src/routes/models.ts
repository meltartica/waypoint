/**
 * `GET /v1/models` — the public OpenAI-compatible listing.
 *
 * Owns the serialized response cache and its validators. It keys on the catalog
 * and alias revisions (plus the catalog TTL), so the 43 KB JSON body is built
 * once per cache generation and cloned as a string; `If-None-Match` answers 304.
 */
import { Hono } from "hono";
import { buildModelCatalog, modelCatalogRevision, type CatalogEntry } from "../services/model-catalog.js";
import { aliasIndex, modelAliasRevision } from "../services/model-aliases.js";
import { providerQualifiedId } from "../services/model-reference.js";
import { etagMatches, listingCacheControl, weakEtag } from "../services/http-cache.js";

export const modelsRoutes = new Hono();

const BODY_TTL_MS = Number(process.env.MODEL_CATALOG_TTL_MS ?? 10_000);
const CACHE_CONTROL = listingCacheControl(BODY_TTL_MS);
let bodyCache:
  | { at: number; catalogRev: number; aliasRev: number; body: string; etag: string }
  | null = null;

// GET /v1/models — OpenAI-compatible model listing.
//
// Public by design: it advertises the models the gateway can route, which is the
// same set for every caller. Each entry's `id` is the exact string to pass back
// to /v1/chat/completions. Built from the shared catalog so every protocol's
// listing surface agrees.
modelsRoutes.get("/models", async (c) => {
  const catalogRev = modelCatalogRevision();
  const aliasRev = modelAliasRevision();
  const cached =
    BODY_TTL_MS > 0 &&
    bodyCache &&
    bodyCache.catalogRev === catalogRev &&
    bodyCache.aliasRev === aliasRev &&
    Date.now() - bodyCache.at < BODY_TTL_MS
      ? bodyCache
      : null;

  let body: string;
  let etag: string;
  if (cached) {
    ({ body, etag } = cached);
  } else {
    /*
     * Aliases are listed only here: a client can send an alias only if it can
     * discover it. They stay out of the dashboard catalog because that catalog
     * drives pricing/routing and an alias there would appear as an unpriced model.
     */
    const catalogRaw = await buildModelCatalog();
    /*
     * Publish provider-qualified ids (`groq/openai/gpt-oss-20b`,
     * `opencode-go/muse-ember-1.1`): the prefix is the models.dev catalog id, which is
     * what OpenCode's gateway discovery uses to resolve the display name and limits,
     * and what keeps same-named models from two providers distinct. Requests accept
     * both forms through `resolveModelReference`.
     */
    const seen = new Set<string>();
    const catalog = catalogRaw.flatMap((entry) => {
      const id = providerQualifiedId(entry.provider ?? entry.owned_by, entry.id);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ ...entry, id }];
    });
    const aliases = Array.from((await aliasIndex()).values()).filter((a) => a.enabled);
    const aliasEntries: CatalogEntry[] = aliases.map((alias) => {
      const target = catalogRaw.find((entry) => entry.id === alias.target);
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
    body = JSON.stringify({ object: "list", data: [...catalog, ...aliasEntries] });
    etag = weakEtag(body);
    const afterCatalogRev = modelCatalogRevision();
    const afterAliasRev = modelAliasRevision();
    if (
      BODY_TTL_MS > 0 &&
      afterCatalogRev === catalogRev &&
      afterAliasRev === aliasRev
    ) {
      bodyCache = {
        at: Date.now(),
        catalogRev: afterCatalogRev,
        aliasRev: afterAliasRev,
        body,
        etag,
      };
    }
  }

  const headers = {
    "Content-Type": "application/json; charset=UTF-8",
    "Cache-Control": CACHE_CONTROL,
    "ETag": etag,
    "Vary": "Accept-Encoding",
  };
  if (etagMatches(c.req.header("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
});
