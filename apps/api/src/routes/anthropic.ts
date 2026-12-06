import { Hono } from "hono";
import { requireCaller, protocolError, callerOf } from "../middleware/protocol-auth.js";
import { may } from "../middleware/roles.js";
import { providerService } from "../services/provider.js";
import { guardedController } from "../services/stream-response.js";
import { isGatewayPolicyError } from "../services/policy-error.js";
import { lastUserText, personalPrompt } from "../services/prompt-personalization.js";
import { recordQuickAnswerUse } from "../services/quick-answer-match.js";
import { TokenCounter } from "@waypoint/adapters";
import type { Message } from "@waypoint/types";

export const anthropicRoutes = new Hono();

const counter = new TokenCounter();

/**
 * Anthropic Messages protocol — what Claude Code speaks.
 *
 * The response is built to the **complete** `Message` shape from the Anthropic
 * SDK's own type definitions (10 fields) and `Usage` (9 fields). Nullable fields
 * are emitted as explicit `null` rather than omitted: strict SDK clients
 * distinguish "absent" from "null", and omitting a declared field is a
 * conformance failure even when the value is null.
 */

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

/** Flatten Anthropic content, preserving tool blocks for the adapter layer. */
function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const b = block as AnthropicBlock;
        if (typeof b === "string") return b;
        if (b?.type === "text" && typeof b.text === "string") return b.text;
        if (b?.type === "tool_result") {
          return typeof b.content === "string"
            ? b.content
            : Array.isArray(b.content)
              ? b.content.map((c: any) => c?.text ?? "").join("\n")
              : "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Convert Anthropic messages into the normalized form.
 *
 * Two structural differences matter: assistant turns carry `tool_use` blocks
 * (which become `toolCalls`), and tool results arrive as `tool_result` blocks
 * inside a **user** message (which becomes `role:"tool"` + `toolCallId`).
 */
function toMessages(system: unknown, raw: unknown): Message[] {
  const messages: Message[] = [];

  if (typeof system === "string" && system.length > 0) {
    messages.push({ role: "system", content: system });
  } else if (Array.isArray(system)) {
    const text = flattenContent(system);
    if (text) messages.push({ role: "system", content: text });
  }

  if (Array.isArray(raw)) {
    for (const m of raw as { role?: string; content?: unknown }[]) {
      const blocks = Array.isArray(m?.content) ? (m.content as AnthropicBlock[]) : null;

      // tool_result blocks become discrete tool messages.
      if (blocks) {
        const results = blocks.filter((b) => b?.type === "tool_result");
        if (results.length) {
          for (const r of results) {
            messages.push({
              role: "tool",
              content:
                typeof r.content === "string"
                  ? r.content
                  : Array.isArray(r.content)
                    ? (r.content as any[]).map((c) => c?.text ?? "").join("\n")
                    : "",
              toolCallId: r.tool_use_id ?? "",
            });
          }
          continue;
        }
      }

      const role = m?.role === "assistant" ? "assistant" : "user";
      const content = flattenContent(m?.content);
      const toolUses = blocks?.filter((b) => b?.type === "tool_use") ?? [];

      if (toolUses.length) {
        messages.push({
          role,
          content,
          toolCalls: toolUses.map((b, i) => ({
            id: b.id ?? `call_${i}`,
            name: b.name ?? "",
            arguments: JSON.stringify(b.input ?? {}),
          })),
        });
      } else if (content) {
        messages.push({ role, content });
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

/** Anthropic's StopReason union, excluding "tool_use" (decided by tool presence). */
function stopReason(finishReason: string): string {
  switch (finishReason) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

anthropicRoutes.post("/messages", requireCaller("anthropic"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;

  if (!body || typeof body.model !== "string" || !Number.isInteger(body.max_tokens)) {
    return protocolError(c, "anthropic", "model and max_tokens (integer) are required.", 400);
  }

  const messages = toMessages(body.system, body.messages);
  if (messages.length === 0) {
    return protocolError(c, "anthropic", "messages must contain at least one entry.", 400);
  }

  /*
   * MCP opt-in and its permission gate.
   *
   * Checked before any provider work so a caller without `mcp.invoke` fails
   * fast, in Anthropic's own error envelope — a Waypoint-shaped 403 would break
   * an Anthropic client, which is the whole reason these routes translate errors.
   */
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
    return protocolError(c, "anthropic", "MCP tool invocation is not permitted for this account.", 403);
  }

  // Anthropic tool definitions map directly onto the normalized definition —
  // `input_schema` is the JSON Schema that OpenAI calls `parameters`.
  const tools = Array.isArray(body.tools)
    ? body.tools
        .filter((t: any) => t?.name)
        .map((t: any) => ({
          name: t.name as string,
          description: t.description as string | undefined,
          parameters: t.input_schema as Record<string, unknown> | undefined,
        }))
    : undefined;

  // Anthropic tool_choice: auto | any | tool | none.
  let toolChoice: "auto" | "none" | "required" | { name: string } | undefined;
  const tc = body.tool_choice;
  if (tc?.type === "auto") toolChoice = "auto";
  else if (tc?.type === "none") toolChoice = "none";
  else if (tc?.type === "any") toolChoice = "required";
  else if (tc?.type === "tool" && tc.name) toolChoice = { name: tc.name };

  /*
   * Personalization, for a Claude Code session.
   *
   * A tool pointed at this gateway is being used by the same person the dashboard
   * describes, so instructions, memory, knowledge, tone and skills apply here for
   * exactly the same reason they apply to `/v1/chat/completions`. `personalize:
   * false` is accepted as the same gateway extension, for one stateless request.
   *
   * Resolved before the provider work so a `direct` saved answer costs no call at
   * all, which is the point of the feature.
   */
  const personal = await personalPrompt(c.get("userId") as string, lastUserText(messages), {
    personalize: body.personalize !== false,
  });

  if (personal.system) {
    /* Ahead of the client's own system prompt: one describes the person, the
     * other the task, and the persona must not read as part of the task. */
    messages.unshift({ role: "system", content: personal.system });
  }

  if (personal.direct) {
    void recordQuickAnswerUse(personal.direct.id);
    const answer = personal.direct.body;
    const id = `msg_${Date.now()}`;

    /* Anthropic's `Message`, with the accounting a run that never reached a model
     * is entitled to: nothing was read and nothing was generated. */
    const directMessage = {
      id,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: answer, citations: null }],
      stop_reason: "end_turn",
      stop_sequence: null,
      stop_details: null,
      container: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
      },
    };

    if (body.stream) {
      const encoder = new TextEncoder();
      const frame = (event: string, data: unknown) =>
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            frame("message_start", { type: "message_start", message: { ...directMessage, content: [] } }),
          );
          controller.enqueue(
            frame("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "", citations: null },
            }),
          );
          controller.enqueue(
            frame("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: answer },
            }),
          );
          controller.enqueue(frame("content_block_stop", { type: "content_block_stop", index: 0 }));
          controller.enqueue(
            frame("message_delta", {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 0 },
            }),
          );
          controller.enqueue(frame("message_stop", { type: "message_stop" }));
          controller.close();
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "X-Accel-Buffering": "no",
        },
      });
    }

    return c.json(directMessage);
  }

  try {
    // Streaming: Anthropic uses **named** SSE events in a fixed order
    // (message_start → content_block_* → message_delta → message_stop).
    if (body.stream) {
      const encoder = new TextEncoder();
      const id = `msg_${Date.now()}`;
      const model = body.model;

      const sse = (event: string, data: unknown) =>
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      const stream = new ReadableStream({
        async start(raw) {
          // See `guardedController`: a client that hangs up cancels the response
          // stream, and writing to it afterwards throws.
          const signal = c.req.raw.signal;
          const controller = guardedController(raw, signal);

          const baseMessage = {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            stop_details: null,
            container: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          };

          let blockIndex = 0;
          let textOpen = false;
          let thinkingOpen = false;
          let closed = false;
          let pendingUsage: { inputTokens: number; outputTokens: number } | undefined;
          const toolBlocks = new Map<number, number>(); // tool index -> block index

          try {
            controller.enqueue(
              sse("message_start", { type: "message_start", message: baseMessage }),
            );

            for await (const event of providerService.chatStream(callerOf(c), {
              model,
              messages,
              maxTokens: body.max_tokens,
              temperature: typeof body.temperature === "number" ? body.temperature : undefined,
              topP: typeof body.top_p === "number" ? body.top_p : undefined,
              stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined,
              signal,
              ...(tools?.length ? { tools } : {}),
              ...(toolChoice ? { toolChoice } : {}),
              // Anthropic clients opt in with `mcp: true`; the permission gate
              // above has already run, so this only carries the decision forward.
              ...(wantsMcp ? { mcp: true as const } : {}),
            })) {
              if (event.type === "reasoning") {
                /*
                 * Extended thinking, as a real Anthropic content block.
                 *
                 * Every adapter normalizes chain-of-thought onto a `reasoning`
                 * event, and this route used to drop it on the floor — so a
                 * thinking model looked silent to Claude Code for the entire
                 * reasoning phase. Thinking precedes the text it precedes, so a
                 * block opened here closes before text or a tool call starts.
                 *
                 * `signature` stays empty: it is what lets a thought be replayed
                 * in a later turn, which this stateless gateway does not do.
                 */
                if (!thinkingOpen) {
                  if (textOpen) {
                    controller.enqueue(
                      sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                    );
                    textOpen = false;
                    blockIndex++;
                  }
                  thinkingOpen = true;
                  controller.enqueue(
                    sse("content_block_start", {
                      type: "content_block_start",
                      index: blockIndex,
                      content_block: { type: "thinking", thinking: "", signature: "" },
                    }),
                  );
                }
                controller.enqueue(
                  sse("content_block_delta", {
                    type: "content_block_delta",
                    index: blockIndex,
                    delta: { type: "thinking_delta", thinking: event.delta },
                  }),
                );
              } else if (event.type === "text") {
                // Thinking and text cannot share a block, so thinking closes first.
                if (thinkingOpen) {
                  controller.enqueue(
                    sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                  );
                  thinkingOpen = false;
                  blockIndex++;
                }
                if (!textOpen) {
                  textOpen = true;
                  controller.enqueue(
                    sse("content_block_start", {
                      type: "content_block_start",
                      index: blockIndex,
                      content_block: { type: "text", text: "", citations: null },
                    }),
                  );
                }
                controller.enqueue(
                  sse("content_block_delta", {
                    type: "content_block_delta",
                    index: blockIndex,
                    delta: { type: "text_delta", text: event.delta },
                  }),
                );
              } else if (event.type === "tool_call") {
                if (!toolBlocks.has(event.index)) {
                  if (thinkingOpen) {
                    controller.enqueue(
                      sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                    );
                    thinkingOpen = false;
                    blockIndex++;
                  }
                  if (textOpen) {
                    controller.enqueue(
                      sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                    );
                    textOpen = false;
                    blockIndex++;
                  }
                  toolBlocks.set(event.index, blockIndex);
                  controller.enqueue(
                    sse("content_block_start", {
                      type: "content_block_start",
                      index: blockIndex,
                      content_block: {
                        type: "tool_use",
                        id: event.id ?? `toolu_${event.index}`,
                        name: event.name ?? "",
                        input: {},
                        caller: { type: "direct" },
                      },
                    }),
                  );
                  blockIndex++;
                }
                if (event.argumentsDelta) {
                  controller.enqueue(
                    sse("content_block_delta", {
                      type: "content_block_delta",
                      index: toolBlocks.get(event.index)!,
                      delta: { type: "input_json_delta", partial_json: event.argumentsDelta },
                    }),
                  );
                }
              } else if (event.type === "tool_result") {
                /*
                 * A tool the GATEWAY executed. Anthropic has no wire shape for
                 * "already ran", so it is reported as a gateway extension keyed by
                 * the tool_use id it answers.
                 *
                 * Emitting a `tool_use` block here would be wrong: the client
                 * would treat it as its own responsibility and run the tool a
                 * second time.
                 */
                controller.enqueue(
                  sse("content_block_delta", {
                    type: "content_block_delta",
                    index: blockIndex,
                    delta: {
                      type: "text_delta",
                      text: `\n[waypoint: ${event.name} ${event.ok ? "succeeded" : "failed"}]\n`,
                    },
                  }),
                );
              } else if (event.type === "usage") {
                // Anthropic reports usage on the terminal message_delta, so it is
                // carried forward and emitted once with the stop reason below —
                // emitting it here as well would duplicate the terminator.
                pendingUsage = event.usage;
              } else if (event.type === "done") {
                // Guard: the service may yield more than one terminal event.
                if (closed) continue;
                closed = true;
                if (thinkingOpen) {
                  controller.enqueue(
                    sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                  );
                  thinkingOpen = false;
                }
                if (textOpen) {
                  controller.enqueue(
                    sse("content_block_stop", { type: "content_block_stop", index: blockIndex }),
                  );
                }
                for (const idx of toolBlocks.values()) {
                  controller.enqueue(
                    sse("content_block_stop", { type: "content_block_stop", index: idx }),
                  );
                }
                controller.enqueue(
                  sse("message_delta", {
                    type: "message_delta",
                    delta: {
                      stop_reason: event.finishReason === "tool_calls" ? "tool_use" : "end_turn",
                      stop_sequence: null,
                    },
                    usage: { output_tokens: event.usage?.outputTokens ?? pendingUsage?.outputTokens ?? 0 },
                  }),
                );
                controller.enqueue(sse("message_stop", { type: "message_stop" }));
              }
            }
          } catch (err: any) {
            controller.enqueue(
              sse("error", {
                type: "error",
                error: { type: "api_error", message: err?.message ?? "stream failed" },
              }),
            );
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
    }

    const response = await providerService.chat(callerOf(c), {
      model: body.model,
      messages,
      maxTokens: body.max_tokens,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined,
      signal: c.req.raw.signal,
      stream: false,
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
    });

    // An assistant turn may contain text, tool calls, or both.
    const content: unknown[] = [];
    if (response.content) {
      content.push({ type: "text", text: response.content, citations: null });
    }
    for (const call of response.toolCalls ?? []) {
      content.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        // Anthropic expects a structured object, not a JSON string.
        input: safeParse(call.arguments),
        caller: { type: "direct" },
      });
    }
    if (content.length === 0) {
      content.push({ type: "text", text: "", citations: null });
    }

    // Full `Message` (10 fields) — see the SDK's Message interface.
    return c.json({
      id: response.id,
      type: "message",
      role: "assistant",
      model: response.model,
      content,
      stop_reason: response.toolCalls?.length ? "tool_use" : stopReason(response.finishReason),
      stop_sequence: null,
      stop_details: null,
      container: null,
      usage: {
        input_tokens: response.usage.inputTokens,
        output_tokens: response.usage.outputTokens,
        cache_creation: null,
        cache_creation_input_tokens: response.usage.cacheWriteTokens ?? null,
        cache_read_input_tokens: response.usage.cacheReadTokens ?? null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
      },
    });
  } catch (err: any) {
    if (isGatewayPolicyError(err)) {
      return protocolError(c, "anthropic", err.message, err.status, { code: err.code });
    }
    return protocolError(c, "anthropic", err?.message ?? "Upstream provider error.", 502);
  }
});

// POST /v1/messages/count_tokens — Claude Code calls this to size context.
anthropicRoutes.post("/messages/count_tokens", requireCaller("anthropic"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;
  const messages = toMessages(body?.system, body?.messages);
  const text = messages.map((m) => m.content).join("\n");
  return c.json({ input_tokens: counter.countTokens(text) });
});
