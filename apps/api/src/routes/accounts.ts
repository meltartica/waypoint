import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";

export const accountRoutes = new Hono();

accountRoutes.use("*", authMiddleware);

// List accounts
accountRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;

  const accounts = await prisma.account.findMany({
    where: { userId },
    select: {
      id: true,
      provider: true,
      email: true,
      nickname: true,
      priority: true,
      apiKey: true,
      active: true,
      lastUsedAt: true,
      createdAt: true,
    },
  });

  // Mask API keys before sending
  const masked = accounts.map((a) => ({
    ...a,
    apiKeyMasked: a.apiKey ? maskKey(a.apiKey) : null,
    apiKey: undefined,
  }));

  return c.json({ success: true, data: masked });
});

function maskKey(key: string): string {
  if (key.length <= 10) return "****";
  return key.slice(0, 6) + "••••••••" + key.slice(-4);
}

const createAccountSchema = z.object({
  provider: z.string().min(1),
  apiKey: z.string().optional(),
  email: z.string().email().optional(),
  password: z.string().optional(),
  endpoint: z.string().url().optional(),
});

// Create account
accountRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();
  const parsed = createAccountSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const account = await prisma.account.upsert({
    where: {
      userId_provider: {
        userId,
        provider: parsed.data.provider,
      },
    },
    update: {
      apiKey: parsed.data.apiKey,
      email: parsed.data.email,
      endpoint: parsed.data.endpoint,
      active: true,
    },
    create: {
      userId,
      provider: parsed.data.provider,
      apiKey: parsed.data.apiKey,
      email: parsed.data.email,
      endpoint: parsed.data.endpoint,
    },
  });

  return c.json({ success: true, data: { id: account.id, provider: account.provider } });
});

// Delete account
accountRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id, userId } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  await prisma.account.delete({ where: { id } });
  return c.json({ success: true });
});

// Toggle account active state
accountRoutes.patch("/:id/toggle", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id, userId } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  const updated = await prisma.account.update({
    where: { id },
    data: { active: !account.active },
  });

  return c.json({ success: true, data: { active: updated.active } });
});

// Update account (nickname, priority, apiKey)
const updateAccountSchema = z.object({
  nickname: z.string().min(1),
  priority: z.number().int().min(1).optional(),
  apiKey: z.string().optional(),
});

accountRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");
  const body = await c.req.json();
  const parsed = updateAccountSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const account = await prisma.account.findFirst({ where: { id, userId } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  const updated = await prisma.account.update({
    where: { id },
    data: {
      nickname: parsed.data.nickname,
      priority: parsed.data.priority,
      apiKey: parsed.data.apiKey,
    },
  });

  return c.json({ success: true, data: { id: updated.id } });
});

// Test account connection
accountRoutes.post("/:id/test", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id, userId } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  // Simple test - try to validate the account config
  try {
    if (account.apiKey) {
      // For API key providers, we can test with a minimal request
      return c.json({ success: true, message: "API key is configured" });
    } else if (account.email) {
      // For web session providers
      return c.json({ success: true, message: "Credentials are configured" });
    } else {
      return c.json({ success: false, message: "No credentials configured" });
    }
  } catch (err: any) {
    return c.json({ success: false, message: err.message });
  }
});
