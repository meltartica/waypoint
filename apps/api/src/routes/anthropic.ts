import { Hono } from "hono";
import { requireCaller, protocolError } from "../middleware/protocol-auth.js";
import { providerService } from "../services/provider.js";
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

  const userId = c.get("userId") as string;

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

  try {
    const response = await providerService.chat(userId, {
      model: body.model,
      messages,
      maxTokens: body.max_tokens,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined,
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
