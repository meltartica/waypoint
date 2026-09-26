import { Hono } from "hono";
import { z } from "zod";
import { randomBytes, createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";

export const gatewayKeyRoutes = new Hono();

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
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
    },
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
    expiresAt: z.string().datetime().nullable().optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { rateLimits, schedule, expiresAt: exp, ...rest } = parsed.data;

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
      expiresAt: exp !== undefined
        ? (exp ? new Date(exp) : null)
        : undefined,
    },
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

  return c.json({ success: true });
});

// POST /v1/gateway-keys/:id/rotate — rotate a key (generate new secret)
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

  const { key, prefix, hash } = generateKey();

  const updated = await prisma.gatewayKey.update({
    where: { id },
    data: {
      keyPrefix: prefix,
      keyHash: hash,
    },
  });

  return c.json({
    success: true,
    data: {
      ...updated,
      key, // Full key — show to user once
    },
  });
});
