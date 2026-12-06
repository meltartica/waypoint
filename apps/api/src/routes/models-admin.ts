import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { thinkingLevels } from "../services/model-thinking.js";
import { buildModelCatalog, invalidateModelCatalog } from "../services/model-catalog.js";
import {
  setVisibility,
  setVisibilityMany,
  visibilityByKey,
  type Scope,
} from "../services/model-visibility.js";

export const modelAdminRoutes = new Hono();

modelAdminRoutes.use("*", authMiddleware);

/**
 * The routable-model table for the Models page.
 *
 * Read from the same shared catalog as `/v1/models`, then joined with the
 * disable markers so the table can show every model — including the ones that
 * are switched off, which by definition are absent from the public listing.
 * That is the one place the two differ, and it is deliberate: you have to be
 * able to see a model to switch it back on.
 */
modelAdminRoutes.get("/", requirePermission("models.view"), async (c) => {
  // `any`: this page has to show a switched-off model in order to switch it back on.
  const catalog = await buildModelCatalog({ surface: "any" });
  const marks = await visibilityByKey();

  // Provider -> set of model ids that are synced but currently disabled, so a
  // disabled model still appears (greyed) rather than vanishing from the page.
  const accounts = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true, models: true },
  });

  const rows = catalog.map((entry) => ({
    id: entry.id,
    provider: entry.owned_by,
    name: entry.name,
    family: entry.family ?? null,
    description: entry.description ?? null,
    // Capability flags the table renders as icons. Absent when the catalog
    // config does not carry them — rendered as "unknown", never guessed.
    reasoning: (entry.config as any)?.reasoning === true,
    // The usable thinking levels, not the raw mechanism list. Empty when the model
    // reasons without levels, or advertises only levels this gateway drops.
    thinkingLevels: thinkingLevels(entry.config),
    toolCall: (entry.config as any)?.tool_call === true,
    attachment: (entry.config as any)?.attachment === true,
    modalities: entry.modalities ?? null,
    contextWindow: entry.limit?.context ?? null,
    maxOutputTokens: entry.limit?.output ?? null,
    cost: entry.cost ?? null,
    pricing: entry.pricing ?? null,
    // Two surfaces, two flags. `enabled` stays the one the row switch drives (both at once),
    // so the page's single switch keeps meaning "everywhere"; the card can split them.
    api: marks.get(`${entry.owned_by}:${entry.id}`)?.api ?? true,
    chat: marks.get(`${entry.owned_by}:${entry.id}`)?.chat ?? true,
    enabled: (marks.get(`${entry.owned_by}:${entry.id}`)?.api ?? true) && (marks.get(`${entry.owned_by}:${entry.id}`)?.chat ?? true),
  }));

  // Disabled models are filtered out of the catalog, so add them back from the
  // stored lists to keep them reachable from this page.
  const present = new Set(rows.map((r) => `${r.provider}:${r.id}`));
  for (const account of accounts) {
    const list = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    for (const model of list) {
      if (typeof model !== "string") continue;
      const key = `${account.provider}:${model}`;
      if (!marks.has(key) || present.has(key)) continue;
      rows.push({
        id: model,
        provider: account.provider,
        name: model,
        family: null,
        description: null,
        reasoning: false,
        thinkingLevels: [],
        toolCall: false,
        attachment: false,
        modalities: null,
        contextWindow: null,
        maxOutputTokens: null,
        cost: null,
        pricing: null,
        api: marks.get(key)?.api ?? false,
        chat: marks.get(key)?.chat ?? false,
        enabled: false,
      });
      present.add(key);
    }
  }

  rows.sort((a, b) => a.name.localeCompare(b.name) || a.provider.localeCompare(b.provider));

  return c.json({ success: true, data: rows });
});

const toggleSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  enabled: z.boolean(),
  /** `all` (the catalogue's single switch) or one surface (the account card's pair). */
  surface: z.enum(["all", "api", "chat"]).default("all"),
});

/** The same operation for a filtered list: "enable everything I am looking at". */
const bulkToggleSchema = z.object({
  items: z
    .array(z.object({ provider: z.string().min(1), model: z.string().min(1) }))
    .min(1)
    .max(2_000),
  enabled: z.boolean(),
  surface: z.enum(["all", "api", "chat"]).default("all"),
});

/**
 * Switch a model on or off gateway-wide.
 *
 * Disabling writes a marker row and enabling deletes it, so the table stays
 * proportional to what is actually switched off instead of to the catalog.
 */
modelAdminRoutes.post("/toggle", requirePermission("models.manage"), async (c) => {
  const body = await c.req.json();
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { provider, model, enabled } = parsed.data;

  /*
   * `model-visibility.ts` owns the write: it reads the current pair of booleans, applies this
   * change and rewrites the markers as the normalised form, so flipping the chat switch never
   * silently re-enables the api one (one row cannot express two states).
   */
  const next = await setVisibility(provider, model, parsed.data.surface as Scope, enabled);

  // The catalog is cached for a few seconds; a switch the user is watching must
  // not appear to flip itself back, so the cache is dropped here rather than
  // waiting for the TTL.
  invalidateModelCatalog();

  return c.json({ success: true, data: { provider, model, ...next } });
});

/** Bulk: the filtered set, one surface or both. Capped, and sequential by design. */
modelAdminRoutes.post("/bulk-toggle", requirePermission("models.manage"), async (c) => {
  const parsed = bulkToggleSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const count = await setVisibilityMany(parsed.data.items, parsed.data.surface as Scope, parsed.data.enabled);
  invalidateModelCatalog();
  return c.json({ success: true, data: { updated: count, enabled: parsed.data.enabled } });
});
