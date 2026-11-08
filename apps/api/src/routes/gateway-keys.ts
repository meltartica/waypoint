import { Hono } from "hono";
import { z } from "zod";
import { randomBytes, createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission, may } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { invalidateBudgetCache } from "../services/budgets.js";
import { auditFrom, diff } from "../services/audit.js";
import { keyUsage, setGraceWindow } from "../services/key-usage.js";

export const gatewayKeyRoutes = new Hono();

/**
 * Per-key usage (T3-3).
 *
 * Registered BEFORE the `/:id` routes for the same reason the folder routes are: Hono
 * dispatches to the first matching pattern, so a later `/usage` would be read as a key
 * whose id is "usage" and answered 404.
 */
gatewayKeyRoutes.get("/gateway-keys/usage", authMiddleware, async (c) => {
  const month = c.req.query("month");
  let from: Date;
  let to: Date;
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const [y, m] = month.split("-").map(Number);
    from = new Date(y, m - 1, 1);
    to = new Date(y, m, 1);
  } else {
    const now = new Date();
    from = new Date(now.getFullYear(), now.getMonth(), 1);
    to = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  }

  /*
   * `usage.viewAll` widens to every key on the instance; without it the list is the
   * caller's own keys. A key list is closer to credentials than to usage, but it is still
   * another person's activity, so the same permission gates it.
   */
  const viewAll = may(c, "usage.viewAll");
  const payload = await keyUsage({ userId: viewAll ? null : (c.get("userId") as string), from, to });
  return c.json({ success: true, data: payload });
});

/** Close a grace window early (revoke the old credential now) or extend it. */
gatewayKeyRoutes.post("/gateway-keys/:id/grace", authMiddleware, requirePermission("keys.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id") ?? "";
  const existing = await prisma.gatewayKey.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Key not found" } }, 404);
  }
  const body = (await c.req.json().catch(() => ({}))) as { hours?: unknown; revoke?: unknown };
  if (body.revoke === true) {
    const cleared = await setGraceWindow(id, null);
    await auditFrom(c, {
      targetType: "gateway_key",
      targetId: id,
      targetLabel: existing.name,
      action: "revoke_previous",
      changes: diff({ previousKeyExpiresAt: existing.previousKeyExpiresAt }, { previousKeyExpiresAt: cleared }),
    });
    return c.json({ success: true, data: { previousKeyExpiresAt: null } });
  }
  const hours = typeof body.hours === "number" ? body.hours : 24;
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) {
    return c.json({ success: false, error: { code: "INVALID_GRACE", message: "hours must be between 0 and 720." } }, 400);
  }
  const expiresAt = await setGraceWindow(id, new Date(Date.now() + hours * 3600_000));
  await auditFrom(c, {
    targetType: "gateway_key",
    targetId: id,
    targetLabel: existing.name,
    action: "extend_grace",
    changes: diff({ previousKeyExpiresAt: existing.previousKeyExpiresAt }, { previousKeyExpiresAt: expiresAt }),
  });
  return c.json({ success: true, data: { previousKeyExpiresAt: expiresAt } });
});

/**
 * A spend cap as this surface accepts it.
 *
 * `period` and `action` have defaults so a caller that only knows the number gets
 * the conservative reading (block, per calendar month) rather than an unbounded
 * one. `limitUsd` is required and must be positive: a limit of 0 has two plausible
 * meanings and is therefore rejected by `parseBudget` on the way back out.
 */
const budgetSchema = z.object({
  limitUsd: z.number().positive().max(1_000_000),
  period: z.enum(["day", "month", "total"]).default("month"),
  action: z.enum(["warn", "block"]).default("block"),
});

// Generate a random API key with prefix
function generateKey(): { key: string; prefix: string; hash: string } {
  const raw = randomBytes(32).toString("base64url");
  const key = `sk_${raw}`;
  const prefix = key.slice(0, 11); // "sk_xxxxxxxx"
  const hash = createHash("sha256").update(key).digest("hex");
  return { key, prefix, hash };
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

// GET /v1/gateway-keys — list all keys for the user
gatewayKeyRoutes.get("/gateway-keys", authMiddleware, requirePermission("keys.view"), async (c) => {
  const userId = c.get("userId") as string;

  const keys = await prisma.gatewayKey.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      keyPrefix: true,
      active: true,
      allowedModels: true,
      maxSessions: true,
      rateLimits: true,
      schedule: true,
      noLog: true,
      autoResolve: true,
      configManage: true,
      allowedConnections: true,
      budget: true,
      expiresAt: true,
      lastUsedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return c.json({ success: true, data: keys });
});

// POST /v1/gateway-keys — create a new key
gatewayKeyRoutes.post("/gateway-keys", authMiddleware, requirePermission("keys.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();

  const schema = z.object({
    name: z.string().min(1).max(100),
    active: z.boolean().default(true),
    allowedModels: z.union([z.literal("all"), z.array(z.string())]).default("all"),
    maxSessions: z.number().int().min(0).default(0),
    rateLimits: z.object({
      requests: z.number().int().min(1),
      window: z.string(), // "1s", "1m", "1h", "1d"
    }).nullable().optional(),
    schedule: z.object({
      enabled: z.boolean(),
      hours: z.tuple([z.number().int().min(0).max(23), z.number().int().min(0).max(23)]),
      days: z.array(z.number().int().min(0).max(6)),
    }).nullable().optional(),
    noLog: z.boolean().default(false),
    /// Let requests through this key use MCP tools without sending `mcp: true`.
    mcpDefault: z.boolean().default(false),
    autoResolve: z.boolean().default(false),
    configManage: z.boolean().default(false),
    allowedConnections: z.union([z.literal("all"), z.array(z.string())]).default("all"),
    /// Spend cap for calls made with this key. Absent means no cap at all.
    budget: budgetSchema.optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { key, prefix, hash } = generateKey();

  const gatewayKey = await prisma.gatewayKey.create({
    data: {
      userId,
      name: parsed.data.name,
      active: parsed.data.active,
      keyPrefix: prefix,
      keyHash: hash,
      allowedModels: parsed.data.allowedModels,
      maxSessions: parsed.data.maxSessions,
      rateLimits: parsed.data.rateLimits ?? undefined,
      schedule: parsed.data.schedule ?? undefined,
      noLog: parsed.data.noLog,
      mcpDefault: parsed.data.mcpDefault,
      autoResolve: parsed.data.autoResolve,
      configManage: parsed.data.configManage,
      allowedConnections: parsed.data.allowedConnections,
      budget: parsed.data.budget ?? undefined,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
    },
  });

  /*
   * Recorded with the settings but never the credential: `keyHash` is in the diff
   * map and `diff()` redacts it by field name, so the trail says "the hash was set"
   * without storing anything that could be replayed.
   */
  await auditFrom(c, {
    targetType: "gateway_key",
    targetId: gatewayKey.id,
    targetLabel: gatewayKey.name,
    action: "create",
    changes: diff(null, {
      name: gatewayKey.name,
      active: gatewayKey.active,
      allowedModels: gatewayKey.allowedModels,
      maxSessions: gatewayKey.maxSessions,
      rateLimits: gatewayKey.rateLimits,
      schedule: gatewayKey.schedule,
      noLog: gatewayKey.noLog,
      mcpDefault: gatewayKey.mcpDefault,
      autoResolve: gatewayKey.autoResolve,
      configManage: gatewayKey.configManage,
      allowedConnections: gatewayKey.allowedConnections,
      budget: gatewayKey.budget,
      expiresAt: gatewayKey.expiresAt,
      keyHash: gatewayKey.keyHash,
    }),
  });

  // Return the full key ONLY on creation — it cannot be retrieved again
  return c.json({
    success: true,
    data: {
      ...gatewayKey,
      key, // Full key — show to user once
    },
  });
});

// PATCH /v1/gateway-keys/:id — update a key
gatewayKeyRoutes.patch("/gateway-keys/:id", authMiddleware, requirePermission("keys.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.gatewayKey.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Key not found" } },
      404,
    );
  }

  const body = await c.req.json();

  const schema = z.object({
    name: z.string().min(1).max(100).optional(),
    active: z.boolean().optional(),
    allowedModels: z.union([z.literal("all"), z.array(z.string())]).optional(),
    maxSessions: z.number().int().min(0).optional(),
    rateLimits: z.object({
      requests: z.number().int().min(1),
      window: z.string(),
    }).nullable().optional(),
    schedule: z.object({
      enabled: z.boolean(),
      hours: z.tuple([z.number().int().min(0).max(23), z.number().int().min(0).max(23)]),
      days: z.array(z.number().int().min(0).max(6)),
    }).nullable().optional(),
    noLog: z.boolean().optional(),
    mcpDefault: z.boolean().optional(),
    autoResolve: z.boolean().optional(),
    configManage: z.boolean().optional(),
    allowedConnections: z.union([z.literal("all"), z.array(z.string())]).optional(),
    /// `null` clears the cap; omitting it leaves the stored one in place.
    budget: budgetSchema.nullable().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { rateLimits, schedule, budget, expiresAt: exp, ...rest } = parsed.data;

  const updated = await prisma.gatewayKey.update({
    where: { id },
    data: {
      ...rest,
      rateLimits: rateLimits !== undefined
        ? (rateLimits === null ? Prisma.JsonNull : rateLimits)
        : undefined,
      schedule: schedule !== undefined
        ? (schedule === null ? Prisma.JsonNull : schedule)
        : undefined,
      budget: budget !== undefined
        ? (budget === null ? Prisma.JsonNull : budget)
        : undefined,
      expiresAt: exp !== undefined
        ? (exp ? new Date(exp) : null)
        : undefined,
    },
  });

  // The cap just changed, so a cached spend figure for this scope must not
  // decide the next request against the old configuration.
  invalidateBudgetCache();

  await auditFrom(c, {
    targetType: "gateway_key",
    targetId: id,
    targetLabel: updated.name,
    action: "update",
    // `existing` is the row as it was before the update, which is what makes this
    // a diff rather than a snapshot - "what changed" is the question an audit log
    // is asked.
    changes: diff(existing as unknown as Record<string, unknown>, {
      name: updated.name,
      active: updated.active,
      allowedModels: updated.allowedModels,
      maxSessions: updated.maxSessions,
      rateLimits: updated.rateLimits,
      schedule: updated.schedule,
      noLog: updated.noLog,
      mcpDefault: updated.mcpDefault,
      autoResolve: updated.autoResolve,
      configManage: updated.configManage,
      allowedConnections: updated.allowedConnections,
      budget: updated.budget,
      expiresAt: updated.expiresAt,
    }),
  });

  return c.json({ success: true, data: updated });
});

// DELETE /v1/gateway-keys/:id — delete a key
gatewayKeyRoutes.delete("/gateway-keys/:id", authMiddleware, requirePermission("keys.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.gatewayKey.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Key not found" } },
      404,
    );
  }

  await prisma.gatewayKey.delete({ where: { id } });

  await auditFrom(c, {
    targetType: "gateway_key",
    targetId: id,
    targetLabel: existing.name,
    action: "delete",
    // A deletion has no "after", so the diff records what was removed. Everything
    // here is non-secret: what is being recorded is the loss of a credential, not
    // the credential.
    changes: diff(
      {
        name: existing.name,
        active: existing.active,
        allowedModels: existing.allowedModels,
        allowedConnections: existing.allowedConnections,
        budget: existing.budget,
      },
      null,
    ),
  });

  return c.json({ success: true });
});

// POST /v1/gateway-keys/:id/rotate — issue a new secret, keeping the old one briefly
gatewayKeyRoutes.post("/gateway-keys/:id/rotate", authMiddleware, requirePermission("keys.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.gatewayKey.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Key not found" } },
      404,
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { graceHours?: unknown; immediate?: unknown };
  /*
   * The grace window, with a safe default.
   *
   * Rotating used to invalidate the old credential at that instant, so every agent
   * holding it broke - an outage caused by the operation whose purpose is to avoid one.
   * The default is therefore a real window (`KEY_ROTATION_GRACE_HOURS`, 24h), and
   * `graceHours: 0` (or `immediate: true`) is the explicit way to demand the old one
   * stop now.
   */
  const defaultHours = Number(process.env.KEY_ROTATION_GRACE_HOURS ?? 24);
  const requested = typeof body.graceHours === "number" ? body.graceHours : body.immediate === true ? 0 : defaultHours;
  if (!Number.isFinite(requested) || requested < 0 || requested > 24 * 30) {
    return c.json(
      { success: false, error: { code: "INVALID_GRACE", message: "graceHours must be between 0 and 720." } },
      400,
    );
  }
  const graceMs = Math.round(requested * 3600_000);

  const { key, prefix, hash } = generateKey();

  const updated = await prisma.gatewayKey.update({
    where: { id },
    data: {
      keyPrefix: prefix,
      keyHash: hash,
      /*
       * The OUTGOING credential becomes the previous one, replacing any previous
       * generation: two overlapping grace windows would make "which key is still valid"
       * a question with several answers.
       */
      previousKeyPrefix: existing.keyPrefix,
      previousKeyHash: existing.keyHash,
      previousKeyExpiresAt: graceMs > 0 ? new Date(Date.now() + graceMs) : null,
      rotatedAt: new Date(),
    },
  });

  /*
   * Rotation is the credential change, so it gets a real action rather than the
   * coarse "create" the middleware would infer from POST. The new value is never
   * recorded - only that the credential was replaced.
   */
  await auditFrom(c, {
    targetType: "gateway_key",
    targetId: id,
    targetLabel: updated.name,
    action: "rotate",
    changes: diff(
      { keyPrefix: existing.keyPrefix, keyHash: existing.keyHash, previousKeyExpiresAt: existing.previousKeyExpiresAt },
      { keyPrefix: updated.keyPrefix, keyHash: updated.keyHash, previousKeyExpiresAt: updated.previousKeyExpiresAt },
    ),
  });

  return c.json({
    success: true,
    data: {
      ...updated,
      key, // Full key — shown to the user once
      /*
       * Stated in the response, not only in the docs: a caller has to know that the old
       * credential still works and until when, because that is a security decision they
       * are making by passing a number here.
       */
      previousKeyValidUntil: updated.previousKeyExpiresAt,
      graceHours: requested,
    },
  });
});