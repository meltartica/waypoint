import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditFrom, diff } from "../services/audit.js";
import { getAliases, setAliases, validateAliases } from "../services/model-aliases.js";
import { buildModelCatalog } from "../services/model-catalog.js";

/**
 * Model aliases: a stable name in place of a provider's model id.
 *
 * The whole list is replaced on write rather than patched entry by entry. The list
 * is small, an edit is atomic (a rename cannot half-apply), and it removes the
 * question of what a partial update means for a list.
 */
export const aliasRoutes = new Hono();

aliasRoutes.use("*", authMiddleware);

aliasRoutes.get("/aliases", requirePermission("usage.view"), async (c) => {
  const [aliases, catalog] = await Promise.all([getAliases(), buildModelCatalog()]);
  return c.json({
    success: true,
    data: {
      aliases,
      /**
       * The real ids an alias may point at, so the editor offers what the gateway can
       * actually route instead of a free-text field that fails at request time.
       */
      models: catalog.map((m) => ({ id: m.id, name: m.name, provider: m.provider })),
      providers: [...new Set(catalog.map((m) => m.provider))].sort(),
    },
  });
});

const aliasSchema = z.object({
  alias: z.string().min(1).max(64),
  target: z.string().min(1).max(200),
  provider: z.string().max(64).nullable().optional(),
  description: z.string().max(300).nullable().optional(),
  enabled: z.boolean().optional(),
});

aliasRoutes.put("/aliases", requirePermission("settings.manage"), async (c) => {
  const parsed = z.object({ aliases: z.array(aliasSchema).max(200) }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "INVALID_ALIASES", message: parsed.error.issues[0]?.message ?? "Invalid aliases" } },
      400,
    );
  }

  const before = await getAliases();
  const catalog = await buildModelCatalog();
  /*
   * Validated against what the catalog can route as well as against itself: an alias
   * that shadows a real model id is ambiguous, and a chain would be followed only as
   * far as the first hop.
   *
   * A target the catalog does not know is a WARNING rather than a rejection: the
   * catalog is a price snapshot that lags, and refusing an id because models.dev has
   * not caught up would make the alias feature unusable for exactly the new models
   * someone wants to name.
   */
  const error = validateAliases(
    parsed.data.aliases.map((a) => ({ ...a, enabled: a.enabled ?? true, provider: a.provider ?? null, description: a.description ?? null })),
    catalog.map((m) => m.id),
  );
  if (error) {
    return c.json({ success: false, error: { code: "INVALID_ALIASES", message: error } }, 400);
  }

  const known = new Set(catalog.map((m) => m.id.toLowerCase()));
  const after = await setAliases(parsed.data.aliases);
  await auditFrom(c, {
    targetType: "routing",
    targetLabel: "Model aliases",
    action: "update",
    // The whole list is the value, so the diff is the list before and after.
    changes: diff(
      { aliases: before.map((a) => `${a.alias} -> ${a.target}${a.provider ? ` @${a.provider}` : ""}`) },
      { aliases: after.map((a) => `${a.alias} -> ${a.target}${a.provider ? ` @${a.provider}` : ""}`) },
    ),
  });

  return c.json({
    success: true,
    data: {
      aliases: after,
      // Reported, not rejected: see above.
      unknownTargets: after.filter((a) => !known.has(a.target.toLowerCase())).map((a) => a.target),
    },
  });
});

/** Whether an alias name is free, so the editor can say so before saving. */
aliasRoutes.get("/aliases/check", requirePermission("usage.view"), async (c) => {
  const name = (c.req.query("alias") ?? "").trim().toLowerCase();
  if (!name) return c.json({ success: true, data: { available: false, reason: "Enter a name." } });
  const [aliases, catalog] = await Promise.all([getAliases(), buildModelCatalog()]);
  if (aliases.some((a) => a.alias.toLowerCase() === name)) {
    return c.json({ success: true, data: { available: false, reason: "An alias with this name already exists." } });
  }
  if (catalog.some((m) => m.id.toLowerCase() === name)) {
    return c.json({ success: true, data: { available: false, reason: "A real model id has this name." } });
  }
  return c.json({ success: true, data: { available: true, reason: null } });
});

/** Providers with an account, for the pin picker. */
aliasRoutes.get("/aliases/providers", requirePermission("usage.view"), async (c) => {
  const rows = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true },
    distinct: ["provider"],
    orderBy: { provider: "asc" },
  });
  return c.json({ success: true, data: rows.map((r) => r.provider) });
});
