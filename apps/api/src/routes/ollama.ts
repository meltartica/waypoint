import { Hono } from "hono";
import { requireCaller, protocolError, callerOf } from "../middleware/protocol-auth.js";
import { may } from "../middleware/roles.js";
import { providerService } from "../services/provider.js";
import { guardedController } from "../services/stream-response.js";
import { isGatewayPolicyError } from "../services/policy-error.js";
import { buildModelCatalog, type CatalogEntry } from "../services/model-catalog.js";
import type { Message } from "@waypoint/types";

export const ollamaRoutes = new Hono();

/**
 * Ollama-compatible surface, so Ollama-based tools see Waypoint as an Ollama host.
 *
 * Reads (`/api/tags`, `/api/version`, `/api/ps`) are public, matching /v1/models.
 * Inference routes require a credential. Streaming here is **NDJSON** (one JSON
 * object per line) — Ollama's wire format — not SSE.
 */

function nowIso() {
  return new Date().toISOString();
}

/** Models emit invalid JSON often enough that a failed parse must not throw. */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Ollama reports a synthetic size/digest; derive stable values from the id. */
function pseudoSize(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 1_000_000;
  return 1_000_000_000 + h * 1000;
}

function pseudoDigest(id: string): string {
  let h = 5381;
  for (const ch of id) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(8, "0").repeat(8).slice(0, 64);
}

function tagEntry(entry: CatalogEntry) {
  const family = entry.family ?? "llama";
  return {
    name: `${entry.id}:latest`,
    model: `${entry.id}:latest`,
    modified_at: nowIso(),
    size: pseudoSize(entry.id),
    digest: pseudoDigest(entry.id),
    details: {
      parent_model: "",
      format: "gguf",
      family,
      families: [family],
      parameter_size: `${Math.max(1, Math.round((entry.limit?.context ?? 8192) / 8192))}B`,
      quantization_level: "Q4_K_M",
    },
  };
}

function toMessages(raw: unknown, prompt?: unknown): Message[] {
  const messages: Message[] = [];

  if (typeof prompt === "string" && prompt.length > 0) {
    messages.push({ role: "user", content: prompt });
  }

  if (Array.isArray(raw)) {
    for (const m of raw as any[]) {
      const role =
        m?.role === "assistant" ? "assistant" : m?.role === "system" ? "system" : "user";
      const content = typeof m?.content === "string" ? m.content : "";
      if (content) messages.push({ role, content });
    }
  }

  return messages;
}

function optionsToParams(options: any) {
  return {
    temperature: typeof options?.temperature === "number" ? options.temperature : undefined,
    topP: typeof options?.top_p === "number" ? options.top_p : undefined,
    maxTokens: Number.isInteger(options?.num_predict) ? options.num_predict : undefined,
    stop: Array.isArray(options?.stop) ? options.stop : undefined,
  };
}

// ─── Public reads ────────────────────────────────────────────────────
ollamaRoutes.get("/version", (c) => c.json({ version: "0.0.0-waypoint" }));

ollamaRoutes.get("/tags", async (c) => {
  const catalog = await buildModelCatalog();
  return c.json({ models: catalog.map(tagEntry) });
});

// Nothing is resident in memory — this gateway is stateless.
ollamaRoutes.get("/ps", (c) => c.json({ models: [] }));

// ─── Inference ───────────────────────────────────────────────────────
ollamaRoutes.post("/chat", requireCaller("ollama"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;
  if (!body || typeof body.model !== "string") {
    return protocolError(c, "ollama", "model is required.", 400);
  }

  const messages = toMessages(body.messages);
  if (messages.length === 0) {
    return protocolError(c, "ollama", "messages must contain at least one entry.", 400);
  }

  // MCP opt-in + permission gate, in Ollama's own error envelope.
  /*
   * `mcpDefault` on the GatewayKey implies MCP for clients that cannot send this
   * Waypoint-only field. An explicit `mcp: false` still wins, so a client can opt
   * out per request; the permission check below is unaffected either way.
   */
  const keyImpliesMcp = c.get("mcpDefault") === true;
  const wantsMcp =
    body.mcp === true ||
    (Array.isArray(body.mcp_servers) && body.mcp_servers.length > 0) ||
    (keyImpliesMcp && body.mcp !== false);
  if (wantsMcp && !may(c, "mcp.invoke")) {
    return protocolError(c, "ollama", "MCP tool invocation is not permitted for this account.", 403);
  }

  const wantsStream = body.stream !== false; // Ollama defaults to streaming

  // Ollama tools are already `{type:"function", function:{name, description, parameters}}`.
  const tools = Array.isArray(body.tools)
    ? body.tools
        .filter((t: any) => t?.function?.name)
        .map((t: any) => ({
          name: t.function.name as string,
          description: t.function.description as string | undefined,
          parameters: t.function.parameters as Record<string, unknown> | undefined,
        }))
    : undefined;

  try {
    /*
     * Buffered and streaming are exclusive paths, each making its own call.
     *
     * Ollama clients stream by DEFAULT (`body.stream !== false`), so contacting
     * the provider here first meant nearly every Ollama request paid for a full
     * buffered generation that was then thrown away — the client saw nothing
     * until that finished. See the same fix in `routes/chat.ts`.
     */
    if (!wantsStream) {
      const response = await providerService.chat(callerOf(c), {
        model: body.model,
        messages,
        signal: c.req.raw.signal,
        ...optionsToParams(body.options),
        stream: false,
        ...(tools?.length ? { tools } : {}),
      });

      return c.json({
        model: body.model,
        created_at: nowIso(),
        message: {
          role: "assistant",
          content: response.content,
          // Ollama's tool_calls carry only `function`; there is no `id`.
          ...(response.toolCalls?.length
            ? {
                tool_calls: response.toolCalls.map((call) => ({
                  function: { name: call.name, arguments: safeParse(call.arguments) },
                })),
              }
            : {}),
        },
        done: true,
        done_reason: response.toolCalls?.length
          ? "stop"
          : response.finishReason === "length"
            ? "length"
            : "stop",
        total_duration: Math.round(response.latencyMs * 1_000_000),
        prompt_eval_count: response.usage.inputTokens,
        eval_count: response.usage.outputTokens,
      });
    }

    // Streaming: emit one incremental NDJSON line per event, then a final line
    // with `done:true`. Ollama's wire format is NDJSON, never SSE.
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(raw) {
        // A disconnected client is a cancelled stream; writing to it throws.
        const controller = guardedController(raw, c.req.raw.signal);

        const line = (obj: unknown) => encoder.encode(`${JSON.stringify(obj)}\n`);
        const stamp = () => nowIso();
        try {
          for await (const event of providerService.chatStream(callerOf(c), {
            model: body.model,
            messages,
            signal: c.req.raw.signal,
            ...optionsToParams(body.options),
            ...(tools?.length ? { tools } : {}),
            // Ollama clients opt in with `mcp: true`; gated above.
            ...(wantsMcp ? { mcp: true as const } : {}),
          })) {
            if (event.type === "text") {
              controller.enqueue(
                line({
                  model: body.model,
                  created_at: stamp(),
                  message: { role: "assistant", content: event.delta },
                  done: false,
                }),
              );
            } else if (event.type === "reasoning") {
              /*
               * Ollama surfaces chain-of-thought on the message's own `thinking`
               * field (the same one `ollama run` prints), never in `content`.
               * Dropping it made a thinking model look like it was stalled on
               * nothing — the wait was real work the client could not see.
               */
              controller.enqueue(
                line({
                  model: body.model,
                  created_at: stamp(),
                  message: { role: "assistant", content: "", thinking: event.delta },
                  done: false,
                }),
              );
            } else if (event.type === "tool_result") {
              /*
               * A tool the GATEWAY ran. Ollama has no native "already executed"
               * frame, so it is surfaced as a `tool` message with a `waypoint`
               * flag — a client must not treat it as its own work to do.
               */
              controller.enqueue(
                line({
                  model: body.model,
                  created_at: stamp(),
                  message: {
                    role: "tool",
                    content: event.content,
                    tool_name: event.name,
                  },
                  waypoint_tool_result: { ok: event.ok, tool_call_id: event.id },
                  done: false,
                }),
              );
            } else if (event.type === "done") {
              controller.enqueue(
                line({
                  model: body.model,
                  created_at: stamp(),
                  message: { role: "assistant", content: "" },
                  done: true,
                  done_reason: event.finishReason === "length" ? "length" : "stop",
                  prompt_eval_count: event.usage?.inputTokens ?? 0,
                  eval_count: event.usage?.outputTokens ?? 0,
                }),
              );
            }
          }
        } catch (err: any) {
          controller.enqueue(line({ error: err?.message ?? "stream failed" }));
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache" },
    });
  } catch (err: any) {
    if (isGatewayPolicyError(err)) {
      return protocolError(c, "ollama", err.message, err.status, { code: err.code });
    }
    return protocolError(c, "ollama", err?.message ?? "Upstream provider error.", 502);
  }
});

ollamaRoutes.post("/generate", requireCaller("ollama"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;
  if (!body || typeof body.model !== "string") {
    return protocolError(c, "ollama", "model is required.", 400);
  }

  const messages = toMessages(undefined, body.prompt);
  if (messages.length === 0) {
    return protocolError(c, "ollama", "prompt is required.", 400);
  }

  try {
    const response = await providerService.chat(callerOf(c), {
      model: body.model,
      messages,
      signal: c.req.raw.signal,
      ...optionsToParams(body.options),
      stream: false,
    });

    const payload = {
      model: body.model,
      created_at: nowIso(),
      response: response.content,
      done: true,
      done_reason: response.finishReason === "length" ? "length" : "stop",
      context: [] as number[],
      total_duration: Math.round(response.latencyMs * 1_000_000),
      prompt_eval_count: response.usage.inputTokens,
      eval_count: response.usage.outputTokens,
    };

    if (body.stream !== true) return c.json(payload);

    const lines =
      JSON.stringify({ ...payload, response: "", done: false }) +
      "\n" +
      JSON.stringify(payload) +
      "\n";

    return new Response(lines, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache" },
    });
  } catch (err: any) {
    if (isGatewayPolicyError(err)) {
      return protocolError(c, "ollama", err.message, err.status, { code: err.code });
    }
    return protocolError(c, "ollama", err?.message ?? "Upstream provider error.", 502);
  }
});

// POST /api/show — Ollama clients read capacity from model_info.context_length.
ollamaRoutes.post("/show", async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;
  const requested = typeof body?.model === "string" ? body.model.replace(/:latest$/, "") : "";

  const catalog = await buildModelCatalog();
  const entry = catalog.find((e) => e.id === requested);

  if (!entry) {
    return c.json({ error: `model '${requested}' not found` }, 404);
  }

  const contextLength = entry.limit?.context ?? 0;
  const family = entry.family ?? "llama";

  return c.json({
    license: "",
    modelfile: `FROM ${entry.id}`,
    parameters: `num_ctx ${contextLength}`,
    template: "{{ .Prompt }}",
    details: {
      parent_model: "",
      format: "gguf",
      family,
      families: [family],
      parameter_size: `${Math.max(1, Math.round(contextLength / 8192))}B`,
      quantization_level: "Q4_K_M",
    },
    model_info: {
      "general.architecture": family,
      // Consumers require a real number here.
      "llama.context_length": contextLength,
      context_length: contextLength,
      ...(entry.limit?.output ? { max_output_tokens: entry.limit.output } : {}),
    },
  });
});
