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
 * Translates the Anthropic wire format onto the normalized ChatRequest and back.
 * Anthropic `content` may be a string OR an array of blocks; both are accepted.
 */

interface AnthropicBlock {
  type: string;
  text?: string;
}

/** Flatten Anthropic content (string | block[]) to plain text. */
function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const b = block as AnthropicBlock;
        if (typeof b === "string") return b;
        if (b?.type === "text" && typeof b.text === "string") return b.text;
        // tool_use / tool_result / image: tolerated but not yet modelled.
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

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
      const role = m?.role === "assistant" ? "assistant" : "user";
      const content = flattenContent(m?.content);
      if (content) messages.push({ role, content });
    }
  }

  return messages;
}

function stopReason(finishReason: string): string {
  switch (finishReason) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "stop_sequence";
    default:
      return "end_turn";
  }
}

anthropicRoutes.post("/messages", requireCaller("anthropic"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;

  if (!body || typeof body.model !== "string" || !Number.isInteger(body.max_tokens)) {
    return protocolError(
      c,
      "anthropic",
      "model and max_tokens (integer) are required.",
      400,
    );
  }

  const messages = toMessages(body.system, body.messages);
  if (messages.length === 0) {
    return protocolError(c, "anthropic", "messages must contain at least one entry.", 400);
  }

  const userId = c.get("userId") as string;

  try {
    const response = await providerService.chat(userId, {
      model: body.model,
      messages,
      maxTokens: body.max_tokens,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined,
      stream: false,
    });

    return c.json({
      id: response.id,
      type: "message",
      role: "assistant",
      model: response.model,
      content: [{ type: "text", text: response.content }],
      stop_reason: stopReason(response.finishReason),
      stop_sequence: null,
      usage: {
        input_tokens: response.usage.inputTokens,
        output_tokens: response.usage.outputTokens,
        ...(response.usage.cacheReadTokens ? { cache_read_input_tokens: response.usage.cacheReadTokens } : {}),
        ...(response.usage.cacheWriteTokens ? { cache_creation_input_tokens: response.usage.cacheWriteTokens } : {}),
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
