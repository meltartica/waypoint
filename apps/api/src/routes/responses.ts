import { Hono } from "hono";
import { requireCaller, protocolError } from "../middleware/protocol-auth.js";
import { providerService } from "../services/provider.js";
import type { Message } from "@waypoint/types";

export const responsesRoutes = new Hono();

/**
 * OpenAI Responses protocol — what Codex speaks.
 *
 * `input` may be a plain string or an array of items (`message` with content
 * blocks, plus `function_call`/`function_call_output` which are tolerated but not
 * yet modelled).
 */

function toMessages(instructions: unknown, input: unknown): Message[] {
  const messages: Message[] = [];

  if (typeof instructions === "string" && instructions.length > 0) {
    messages.push({ role: "system", content: instructions });
  }

  if (typeof input === "string") {
    if (input) messages.push({ role: "user", content: input });
    return messages;
  }

  if (Array.isArray(input)) {
    for (const item of input as any[]) {
      // Tolerate non-message items rather than failing the whole request.
      if (!item || (item.type && item.type !== "message")) continue;

      const role = item.role === "assistant" ? "assistant" : item.role === "system" ? "system" : "user";
      let text = "";

      if (typeof item.content === "string") {
        text = item.content;
      } else if (Array.isArray(item.content)) {
        text = item.content
          .map((block: any) => {
            if (typeof block === "string") return block;
            if (typeof block?.text === "string") return block.text;
            return "";
          })
          .filter(Boolean)
          .join("\n");
      }

      if (text) messages.push({ role, content: text });
    }
  }

  return messages;
}

responsesRoutes.post("/responses", requireCaller("openai"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as any;

  if (!body || typeof body.model !== "string") {
    return protocolError(c, "openai", "model is required.", 400);
  }

  const messages = toMessages(body.instructions, body.input);
  if (messages.length === 0) {
    return protocolError(c, "openai", "input must contain at least one message.", 400);
  }

  // Responses API uses max_output_tokens; accept max_tokens too.
  const maxTokens =
    Number.isInteger(body.max_output_tokens) ? body.max_output_tokens
    : Number.isInteger(body.max_tokens) ? body.max_tokens
    : undefined;

  const userId = c.get("userId") as string;

  try {
    const response = await providerService.chat(userId, {
      model: body.model,
      messages,
      maxTokens,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stream: false,
    });

    const created = Math.floor(Date.now() / 1000);
    const messageId = `msg_${response.id}`;

    return c.json({
      id: `resp_${response.id}`,
      object: "response",
      created_at: created,
      status: "completed",
      model: response.model,
      output: [
        {
          type: "message",
          id: messageId,
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: response.content, annotations: [] }],
        },
      ],
      // Convenience field the SDKs also expose.
      output_text: response.content,
      usage: {
        input_tokens: response.usage.inputTokens,
        output_tokens: response.usage.outputTokens,
        total_tokens: response.usage.totalTokens,
        ...(response.usage.cacheReadTokens
          ? { input_tokens_details: { cached_tokens: response.usage.cacheReadTokens } }
          : {}),
      },
      incomplete_details: null,
    });
  } catch (err: any) {
    return protocolError(c, "openai", err?.message ?? "Upstream provider error.", 502);
  }
});
