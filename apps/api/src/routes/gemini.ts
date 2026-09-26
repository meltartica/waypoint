import { Hono } from "hono";
import { requireCaller, protocolError } from "../middleware/protocol-auth.js";
import { may } from "../middleware/roles.js";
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

/** Parse the shared request inputs once, for both the buffered and streaming paths. */
async function parseRequest(c: any) {
  const segment = String(c.req.param("rest") ?? "");
  const rawModel = segment.includes(":") ? segment.slice(0, segment.lastIndexOf(":")) : segment;
  const model = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel;

  const body = (await c.req.json().catch(() => null)) as any;
  const messages = toMessages(body?.systemInstruction, body?.contents);
  const cfg = body?.generationConfig ?? {};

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

  return {
    model,
    messages,
    tools,
    // MCP opt-in is a gateway extension read from the TOP LEVEL of the body —
    // Gemini's own schema has no such field, and putting it inside
    // `generationConfig` would look like a native option it is not.
    wantsMcp: body?.mcp === true || (Array.isArray(body?.mcp_servers) && body.mcp_servers.length > 0),
    request: {
      model,
      messages,
      maxTokens: Number.isInteger(cfg.maxOutputTokens) ? cfg.maxOutputTokens : undefined,
      temperature: typeof cfg.temperature === "number" ? cfg.temperature : undefined,
      topP: typeof cfg.topP === "number" ? cfg.topP : undefined,
      stop: Array.isArray(cfg.stopSequences) ? cfg.stopSequences : undefined,
      ...(tools?.length ? { tools } : {}),
    },
  };
}

async function generate(c: any) {
  const { model, messages, tools, request } = await parseRequest(c);

  if (!model) {
    return protocolError(c, "gemini", "model is required.", 400);
  }
  if (messages.length === 0) {
    return protocolError(c, "gemini", "contents must contain at least one entry.", 400);
  }

  const userId = c.get("userId") as string;
  void tools;

  const response = await providerService.chat(userId, { ...request, stream: false });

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
    if (!isStream) {
      return c.json(await generate(c));
    }

    // Streaming: Gemini emits whole candidate objects per SSE `data:` frame (it
    // does not send text deltas), so each chunk carries the new text only.
    const { model, messages, request, wantsMcp: bodyWantsMcp } = await parseRequest(c);
    if (!model || messages.length === 0) {
      return protocolError(c, "gemini", "model and contents are required.", 400);
    }

    const userId = c.get("userId") as string;

    /*
     * Fold in the GatewayKey default. `parseRequest` cannot see the Hono context
     * values, so the key's contribution is applied here where both are in scope.
     * An explicit `mcp: false` still opts out.
     */
    const keyImpliesMcp = c.get("mcpDefault") === true;
    const wantsMcp = bodyWantsMcp || keyImpliesMcp;

    // MCP opt-in + permission gate, reported in Gemini's own error envelope.
    if (wantsMcp && !may(c, "mcp.invoke")) {
      return protocolError(c, "gemini", "MCP tool invocation is not permitted for this account.", 403);
    }

    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        const frame = (obj: unknown) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
        try {
          for await (const event of providerService.chatStream(userId, { ...request, ...(wantsMcp ? { mcp: true as const } : {}) })) {
            if (event.type === "text") {
              controller.enqueue(
                frame({
                  candidates: [
                    { content: { role: "model", parts: [{ text: event.delta }] }, index: 0 },
                  ],
                }),
              );
            } else if (event.type === "tool_call" && event.name) {
              controller.enqueue(
                frame({
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [{ functionCall: { name: event.name, args: safeParse(event.argumentsDelta ?? "{}") } }],
                      },
                      index: 0,
                    },
                  ],
                }),
              );
            } else if (event.type === "tool_result") {
              /*
               * A tool the GATEWAY ran. Sent as a `functionResponse` part so a
               * Gemini client can render it, with a `waypoint` marker so it is
               * distinguishable from a result the client itself produced —
               * otherwise a client might answer the same call twice.
               */
              controller.enqueue(
                frame({
                  candidates: [
                    {
                      content: {
                        role: "user",
                        parts: [
                          {
                            functionResponse: {
                              name: event.name,
                              response: { waypoint: true, ok: event.ok, content: event.content },
                            },
                          },
                        ],
                      },
                      index: 0,
                    },
                  ],
                }),
              );
            } else if (event.type === "done") {
              controller.enqueue(
                frame({
                  candidates: [
                    {
                      content: { role: "model", parts: [] },
                      finishReason: finishReason(event.finishReason),
                      index: 0,
                    },
                  ],
                  usageMetadata: event.usage
                    ? {
                        promptTokenCount: event.usage.inputTokens,
                        candidatesTokenCount: event.usage.outputTokens,
                        totalTokenCount: event.usage.totalTokens,
                      }
                    : undefined,
                  modelVersion: event.model || model,
                }),
              );
            }
          }
        } catch (err: any) {
          controller.enqueue(frame({ error: { code: 502, message: err?.message ?? "stream failed", status: "INTERNAL" } }));
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        // Hop-by-hop: setting it here made nginx report a premature upstream
        // close on long streams. X-Accel-Buffering is the proxy-safe hint.
        "X-Accel-Buffering": "no",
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
