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

      // A functionResponse part is a tool result, not user text.
      const responses = parts.filter((p: any) => p?.functionResponse);
      if (responses.length) {
        for (const r of responses) {
          messages.push({
            role: "tool",
            content:
              typeof r.functionResponse?.response === "string"
                ? r.functionResponse.response
                : JSON.stringify(r.functionResponse?.response ?? {}),
            toolCallId: r.functionResponse?.name ?? "",
          });
        }
        continue;
      }

      const text = parts.map((p: any) => p?.text ?? "").filter(Boolean).join("\n");
      const calls = parts.filter((p: any) => p?.functionCall);

      if (calls.length) {
        messages.push({
          role,
          content: text,
          toolCalls: calls.map((p: any, i: number) => ({
            id: `${p.functionCall?.name ?? "call"}_${i}`,
            name: p.functionCall?.name ?? "",
            arguments: JSON.stringify(p.functionCall?.args ?? {}),
          })),
        });
      } else if (text) {
        messages.push({ role, content: text });
      }
    }
  }

  return messages;
}

/** Models emit invalid JSON often enough that a failed parse must not throw. */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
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

  // Gemini tool shape: tools[].functionDeclarations[]. {name, description, parameters}
  const tools = Array.isArray(body?.tools)
    ? body.tools
        .flatMap((t: any) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []))
        .filter((d: any) => d?.name)
        .map((d: any) => ({
          name: d.name as string,
          description: d.description as string | undefined,
          parameters: d.parameters as Record<string, unknown> | undefined,
        }))
    : undefined;

  const response = await providerService.chat(userId, {
    model,
    messages,
    maxTokens: Number.isInteger(cfg.maxOutputTokens) ? cfg.maxOutputTokens : undefined,
    temperature: typeof cfg.temperature === "number" ? cfg.temperature : undefined,
    topP: typeof cfg.topP === "number" ? cfg.topP : undefined,
    stop: Array.isArray(cfg.stopSequences) ? cfg.stopSequences : undefined,
    stream: false,
    ...(tools?.length ? { tools } : {}),
  });

  // A function call is a `functionCall` part; Gemini has no distinct finish
  // reason for it, so the candidate still reports STOP.
  const parts: unknown[] = [];
  if (response.content) parts.push({ text: response.content });
  for (const call of response.toolCalls ?? []) {
    parts.push({
      functionCall: {
        name: call.name,
        args: safeParse(call.arguments),
      },
    });
  }
  if (parts.length === 0) parts.push({ text: "" });

  return {
    candidates: [
      {
        content: { role: "model", parts },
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
