import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { opencodeHeaders } from "@waypoint/adapters";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { PROVIDER_MAP } from "../services/pricing.js";

export const providerRoutes = new Hono();

providerRoutes.use("*", authMiddleware);

// List available providers
providerRoutes.get("/", async (c) => {
  const providers = [
    { name: "openai", label: "OpenAI", type: "api_key", modelsUrl: "https://api.openai.com/v1/models" },
    { name: "anthropic", label: "Anthropic", type: "api_key", modelsUrl: "https://api.anthropic.com/v1/models" },
    { name: "google", label: "Google Gemini", type: "api_key", modelsUrl: "https://generativelanguage.googleapis.com/v1/models" },
    { name: "groq", label: "Groq", type: "api_key", modelsUrl: "https://api.groq.com/openai/v1/models" },
    { name: "deepseek", label: "DeepSeek", type: "api_key", modelsUrl: "https://api.deepseek.com/v1/models" },
    { name: "mistral", label: "Mistral AI", type: "api_key", modelsUrl: "https://api.mistral.ai/v1/models" },
    { name: "github_copilot", label: "GitHub Copilot", type: "oauth" },
    { name: "github_codex", label: "GitHub Codex", type: "oauth" },
    { name: "xiaomi_mimo", label: "Xiaomi MiMo", type: "api_key", modelsUrl: "https://api.xiaomimimo.com/v1/models" },
    { name: "opencode_zen", label: "OpenCode Zen", type: "api_key" },
    { name: "opencode_go", label: "OpenCode Go", type: "api_key" },
  ];

  return c.json({ success: true, data: providers });
});

// Fetch models from provider API (returns saved models if available)
providerRoutes.get("/:provider/models", async (c) => {
  const userId = c.get("userId") as string;
  const provider = c.req.param("provider");

  const account = await prisma.account.findFirst({
    where: { userId, provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
  }

  // Return saved models if available.
  //
  // `data` stays a plain array of ids for existing consumers (the dashboard and
  // QuickChat both treat it as string[]). `details` carries the catalog metadata
  // per id — notably the context/output limits, which clients need in order to
  // size a request and which a bare id cannot express.
  if (account.models) {
    const ids = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    const modelIds = ids.filter((m): m is string => typeof m === "string" && m.length > 0);

    const modelsDev = PROVIDER_MAP[provider] ?? provider;
    const prices = modelIds.length
      ? await prisma.modelPrice.findMany({
          where: { provider: modelsDev, model: { in: modelIds } },
        })
      : [];
    const priceIndex = new Map(prices.map((p) => [p.model, p]));

    const details = modelIds.map((id) => {
      const price = priceIndex.get(id);
      const config = (price?.config ?? null) as {
        limit?: { context?: unknown; output?: unknown };
      } | null;
      const contextLimit =
        typeof config?.limit?.context === "number" ? config.limit.context : undefined;
      const outputLimit =
        typeof config?.limit?.output === "number" ? config.limit.output : undefined;

      return {
        id,
        object: "model" as const,
        owned_by: provider,
        ...(price?.name ? { name: price.name } : {}),
        ...(contextLimit !== undefined || outputLimit !== undefined
          ? { limit: { context: contextLimit, output: outputLimit } }
          : {}),
        ...(contextLimit !== undefined ? { context_length: contextLimit } : {}),
        ...(outputLimit !== undefined ? { max_output_tokens: outputLimit } : {}),
        ...(price
          ? {
              pricing: {
                prompt: price.input,
                completion: price.output,
                cache_read: price.cacheRead,
                cache_write: price.cacheWrite,
              },
            }
          : {}),
      };
    });

    return c.json({ success: true, data: modelIds, details, saved: true });
  }

  return c.json({ success: true, data: [], details: [], saved: false });
});

// Sync models (fetches from API and saves to DB)
providerRoutes.post("/:provider/models/sync", async (c) => {
  const userId = c.get("userId") as string;
  const provider = c.req.param("provider");

  const account = await prisma.account.findFirst({
    where: { userId, provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
  }

  try {
    const models = await fetchModelsFromProvider(provider, account.apiKey ?? undefined, account.endpoint ?? undefined);

    // Save models to DB
    await prisma.account.update({
      where: { id: account.id },
      data: { models },
    });

    return c.json({ success: true, data: models });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "SYNC_FAILED", message: err.message } },
      500,
    );
  }
});

// Test a specific model
providerRoutes.post("/:provider/models/test", async (c) => {
  const userId = c.get("userId") as string;
  const provider = c.req.param("provider");
  const body = await c.req.json();
  const model = body.model;

  if (!model) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Model is required" } },
      400,
    );
  }

  const account = await prisma.account.findFirst({
    where: { userId, provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
  }

  try {
    // Make a minimal request to test the model
    const result = await testModel(provider, model, account.apiKey ?? undefined, account.endpoint ?? undefined);
    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json({ success: false, error: { code: "TEST_FAILED", message: err.message } });
  }
});

const defaultEndpoints: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta/interactions",
  deepseek: "https://api.deepseek.com/v1",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
  xiaomi_mimo: "https://api.xiaomimimo.com/v1",
  opencode_zen: "https://opencode.ai/zen/v1",
  opencode_go: "https://opencode.ai/zen/go/v1",
};

async function fetchModelsFromProvider(provider: string, apiKey?: string, endpoint?: string): Promise<string[]> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const base = endpoint || defaultEndpoints[provider];
  let url = "";

  switch (provider) {
    case "openai":
    case "deepseek":
    case "groq":
    case "mistral":
    case "xiaomi_mimo":
    case "opencode_zen":
    case "opencode_go": {
      if (!base) throw new Error(`No endpoint configured for ${provider}`);
      url = `${base}/models`;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      break;
    }
    case "anthropic": {
      url = "https://api.anthropic.com/v1/models";
      if (apiKey) headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      break;
    }
    case "google": {
      url = `https://generativelanguage.googleapis.com/v1/models?key=${apiKey ?? ""}`;
      break;
    }
    default:
      throw new Error(`Model fetching not supported for ${provider}`);
  }

  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`API returned ${res.status}: ${res.statusText}`);

  const data = await res.json() as any;
  if (provider === "google") return (data.models ?? []).map((m: any) => m.name?.replace("models/", "")).filter(Boolean);
  return (data.data ?? []).map((m: any) => m.id).filter(Boolean);
}

export async function testModel(provider: string, model: string, apiKey?: string, endpoint?: string): Promise<{ latencyMs: number }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const base = endpoint || defaultEndpoints[provider];
  let url = "";
  let body: any = {};

  switch (provider) {
    case "openai":
    case "deepseek":
    case "groq":
    case "mistral":
    case "xiaomi_mimo":
    case "opencode_zen":
    case "opencode_go": {
      if (!base) throw new Error(`No endpoint configured for ${provider}`);
      url = `${base}/chat/completions`;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      body = { model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 };
      break;
    }
    case "anthropic": {
      url = "https://api.anthropic.com/v1/messages";
      if (apiKey) headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = { model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 };
      break;
    }
    case "google": {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      body = { contents: [{ parts: [{ text: "Hi" }] }] };
      break;
    }
    default:
      throw new Error(`Model testing not supported for ${provider}`);
  }

  // OpenCode Go/Zen need a session id on chat traffic; a model test is a
  // one-off request, so give it its own id rather than a conversation's.
  if (provider === "opencode_zen" || provider === "opencode_go") {
    Object.assign(headers, opencodeHeaders(`wp-test-${randomUUID()}`));
  }

  const start = Date.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return { latencyMs: Date.now() - start };
}
