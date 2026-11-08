import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { buildModelCatalog, invalidateModelCatalog } from "../services/model-catalog.js";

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
  const catalog = await buildModelCatalog();
  const disabled = await prisma.disabledModel.findMany({
    select: { provider: true, model: true },
  });
  const disabledKeys = new Set(disabled.map((d) => `${d.provider}:${d.model}`));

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
    toolCall: (entry.config as any)?.tool_call === true,
    attachment: (entry.config as any)?.attachment === true,
    modalities: entry.modalities ?? null,
    contextWindow: entry.limit?.context ?? null,
    maxOutputTokens: entry.limit?.output ?? null,
    cost: entry.cost ?? null,
    pricing: entry.pricing ?? null,
    enabled: !disabledKeys.has(`${entry.owned_by}:${entry.id}`),
  }));

  // Disabled models are filtered out of the catalog, so add them back from the
  // stored lists to keep them reachable from this page.
  const present = new Set(rows.map((r) => `${r.provider}:${r.id}`));
  for (const account of accounts) {
    const list = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    for (const model of list) {
      if (typeof model !== "string") continue;
      const key = `${account.provider}:${model}`;
      if (!disabledKeys.has(key) || present.has(key)) continue;
      rows.push({
        id: model,
        provider: account.provider,
        name: model,
        family: null,
        description: null,
        reasoning: false,
        toolCall: false,
        attachment: false,
        modalities: null,
        contextWindow: null,
        maxOutputTokens: null,
        cost: null,
        pricing: null,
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

  if (enabled) {
    await prisma.disabledModel.deleteMany({ where: { provider, model } });
  } else {
    // Upsert rather than create: two rapid toggles must not 500 on the unique
    // constraint.
    await prisma.disabledModel.upsert({
      where: { provider_model: { provider, model } },
      create: { provider, model },
      update: {},
    });
  }

  // The catalog is cached for a few seconds; a switch the user is watching must
  // not appear to flip itself back, so the cache is dropped here rather than
  // waiting for the TTL.
  invalidateModelCatalog();

  return c.json({ success: true, data: { provider, model, enabled } });
});
