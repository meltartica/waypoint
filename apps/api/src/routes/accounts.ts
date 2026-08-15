import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { testModel } from "./providers.js";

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
      endpoint: true,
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
  nickname: z.string().min(1),
  priority: z.number().int().min(1).optional(),
  apiKey: z.string().optional(),
  email: z.string().email().optional(),
  password: z.string().optional(),
  endpoint: z.string().optional(),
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
      nickname: parsed.data.nickname,
      priority: parsed.data.priority ?? 1,
      apiKey: parsed.data.apiKey,
      email: parsed.data.email,
      endpoint: parsed.data.endpoint,
      active: true,
    },
    create: {
      userId,
      provider: parsed.data.provider,
      nickname: parsed.data.nickname,
      priority: parsed.data.priority ?? 1,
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

// Update account (nickname, priority, endpoint, apiKey)
const updateAccountSchema = z.object({
  nickname: z.string().min(1),
  priority: z.number().int().min(1).optional(),
  endpoint: z.string().optional(),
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
      endpoint: parsed.data.endpoint,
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

  // Real test — make a minimal request to the provider with the stored key
  try {
    if (!account.apiKey) {
      return c.json({ success: false, message: "No API key configured" });
    }

    const model = (account.models as string[] | null)?.[0] ?? defaultModels[account.provider];
    if (!model) {
      return c.json({ success: false, message: `No model to test for ${account.provider}` });
    }

    const result = await testModel(account.provider, model, account.apiKey, account.endpoint ?? undefined);
    return c.json({
      success: true,
      message: `API key works — responded in ${result.latencyMs}ms`,
      data: result,
    });
  } catch (err: any) {
    return c.json({ success: false, message: err.message });
  }
});

// Smallest model per provider for key validation
const defaultModels: Record<string, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  google: "gemini-1.5-flash",
  groq: "llama-3.1-8b-instant",
  deepseek: "deepseek-chat",
  mistral: "mistral-small-latest",
  xiaomi_mimo: "mimo-7b",
  opencode_zen: "gemini-2.0-flash",
  opencode_go: "gpt-4o-mini",
};
