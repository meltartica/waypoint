import { Hono } from "hono";
import { requireCaller, protocolError } from "../middleware/protocol-auth.js";
import { providerService } from "../services/provider.js";
import { buildModelCatalog } from "../services/model-catalog.js";
import type { Message } from "@waypoint/types";

export const geminiRoutes = new Hono();

/**
 * Gemini native protocol — generateContent / streamGenerateContent.
 *
 * Shape: `{contents:[{role:"user"|"model",parts:[{text}]}], systemInstruction?,
 * generationConfig?}`. Gemini calls the assistant role "model".
 */

function toMessages(systemInstruction: unknown, contents: unknown): Message[] {
  const messages: Message[] = [];

  const sysParts = (systemInstruction as any)?.parts;
  if (Array.isArray(sysParts)) {
    const text = sysParts.map((p: any) => p?.text ?? "").filter(Boolean).join("\n");
    if (text) messages.push({ role: "system", content: text });
  }

  if (Array.isArray(contents)) {
    for (const entry of contents as any[]) {
      // Gemini uses "model" for the assistant turn.
      const role = entry?.role === "model" ? "assistant" : "user";
      const parts = Array.isArray(entry?.parts) ? entry.parts : [];
      const text = parts.map((p: any) => p?.text ?? "").filter(Boolean).join("\n");
      if (text) messages.push({ role, content: text });
    }
  }

  return messages;
}

function finishReason(reason: string): string {
  switch (reason) {
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "STOP";
  }
}

async function generate(c: any) {
  // Hono does not expose a param that spans the `:method` suffix on an escaped
  // colon, so the whole segment is captured and split here. Accepts both
  // "gemini-3-flash" and "models/gemini-3-flash".
  const segment = String(c.req.param("rest") ?? "");
  const rawModel = segment.includes(":") ? segment.slice(0, segment.lastIndexOf(":")) : segment;
  const model = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel;

  if (!model) {
    return protocolError(c, "gemini", "model is required.", 400);
  }

  const body = (await c.req.json().catch(() => null)) as any;
  const messages = toMessages(body?.systemInstruction, body?.contents);

  if (messages.length === 0) {
    return protocolError(c, "gemini", "contents must contain at least one entry.", 400);
  }

  const cfg = body?.generationConfig ?? {};
  const userId = c.get("userId") as string;

  const response = await providerService.chat(userId, {
    model,
    messages,
    maxTokens: Number.isInteger(cfg.maxOutputTokens) ? cfg.maxOutputTokens : undefined,
    temperature: typeof cfg.temperature === "number" ? cfg.temperature : undefined,
    topP: typeof cfg.topP === "number" ? cfg.topP : undefined,
    stop: Array.isArray(cfg.stopSequences) ? cfg.stopSequences : undefined,
    stream: false,
  });

  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text: response.content }] },
        finishReason: finishReason(response.finishReason),
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: response.usage.inputTokens,
      candidatesTokenCount: response.usage.outputTokens,
      totalTokenCount: response.usage.totalTokens,
      ...(response.usage.cacheReadTokens
        ? { cachedContentTokenCount: response.usage.cacheReadTokens }
        : {}),
    },
    modelVersion: response.model,
  };
}

// POST /v1beta/models/{model}:generateContent
// POST /v1beta/models/{model}:streamGenerateContent
//
// One handler for both methods: Hono dispatches to the first route matching a
// pattern, so two separate registrations on the same path would shadow each
// other. The `:method` suffix decides the behaviour here.
geminiRoutes.post("/models/:rest{.+}", requireCaller("gemini"), async (c) => {
  const segment = String(c.req.param("rest") ?? "");
  const isStream = segment.includes(":streamGenerateContent");
  const isGenerate = segment.includes(":generateContent");

  if (!isStream && !isGenerate) {
    return protocolError(c, "gemini", "Unsupported method.", 404);
  }

  try {
    const payload = await generate(c);

    if (!isStream) return c.json(payload);

    // Gemini streams SSE `data:` frames of the same candidate objects.
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    return new Response(frame, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  } catch (err: any) {
    return protocolError(c, "gemini", err?.message ?? "Upstream provider error.", 502);
  }
});

// GET /v1beta/models — Gemini-shaped listing. Public, like /v1/models.
geminiRoutes.get("/models", async (c) => {
  const catalog = await buildModelCatalog();

  const models = catalog.map((entry) => ({
    name: `models/${entry.id}`,
    displayName: entry.name ?? entry.id,
    ...(entry.description ? { description: entry.description } : {}),
    inputTokenLimit: entry.limit?.context ?? 0,
    outputTokenLimit: entry.limit?.output ?? 0,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
  }));

  return c.json({ models });
});
