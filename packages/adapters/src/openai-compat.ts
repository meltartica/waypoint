import type { ChatRequest, Message, MessageContent, StreamEvent, ToolCall, ToolChoice } from "@waypoint/types";

/**
 * Shared mapping for providers that speak the OpenAI Chat Completions wire
 * format (openai, deepseek, groq, mistral, opencode zen/go). They differ only in
 * auth and base URL, so the tool/message translation is identical.
 */

/**
 * Map a message body to OpenAI's content shape.
 *
 * A plain string passes through untouched — that is the overwhelmingly common
 * case and stays byte-identical to before. Only a multimodal body becomes the
 * parts array, and images use OpenAI's `image_url` form with an inline data URL
 * because the gateway hands adapters bytes it already holds, never a hosted URL.
 */
export function toOpenAIContent(content: MessageContent) {
  if (typeof content === "string") return content;
  return content.map((part) =>
    part.type === "text"
      ? { type: "text" as const, text: part.text }
      : {
          type: "image_url" as const,
          image_url: { url: `data:${part.mimeType};base64,${part.data}` },
        },
  );
}

export type OpenAIContentEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string };

/**
 * Read one assistant `content` value.
 *
 * Most providers send a string. Mistral switches it to an array when a reasoning model is used:
 * `{type:"thinking", thinking:[{type:"text", text}]}` while it thinks, then `{type:"text", text}`.
 * Ignoring that array (the old behaviour) dropped the WHOLE reply, reasoning and answer alike.
 */
export function fromOpenAIContent(raw: unknown): OpenAIContentEvent[] {
  if (typeof raw === "string") {
    return raw.length > 0 ? [{ type: "text", delta: raw }] : [];
  }
  if (!Array.isArray(raw)) return [];

  const events: OpenAIContentEvent[] = [];
  for (const part of raw as any[]) {
    if (part?.type === "thinking" && Array.isArray(part.thinking)) {
      const thinking = part.thinking
        .map((inner: any) => (typeof inner?.text === "string" ? inner.text : ""))
        .join("");
      if (thinking) events.push({ type: "reasoning", delta: thinking });
    } else if (typeof part?.text === "string" && part.text.length > 0) {
      events.push({ type: "text", delta: part.text });
    }
  }
  return events;
}

/** OpenAI tool definitions: `{type:"function", function:{name, description, parameters}}`. */
export function toOpenAITools(request: ChatRequest) {
  if (!request.tools?.length) return undefined;
  return request.tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters ?? { type: "object", properties: {} },
    },
  }));
}

/** OpenAI tool_choice: "auto" | "none" | "required" | {type:"function", function:{name}}. */
export function toOpenAIToolChoice(choice: ToolChoice | undefined) {
  if (!choice) return undefined;
  if (typeof choice === "string") return choice;
  return { type: "function" as const, function: { name: choice.name } };
}

/**
 * Map a normalized message onto OpenAI's message shapes.
 *
 * Three cases differ from a plain `{role, content}`:
 *  - an assistant turn that requested tools carries `tool_calls`
 *  - a `tool` turn is a result and must reference `tool_call_id`
 *  - `content` is null (not "") on an assistant turn that only called tools
 */
export function toOpenAIMessages(messages: Message[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool" as const,
        content: m.content,
        tool_call_id: m.toolCallId ?? "",
      };
    }

    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant" as const,
        content: m.content || null,
        tool_calls: m.toolCalls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }

    return { role: m.role as "system" | "user" | "assistant", content: toOpenAIContent(m.content) };
  });
}

/** Read the model's requested tool calls, keeping `arguments` as the raw JSON string. */
export function fromOpenAIToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const calls: ToolCall[] = [];
  for (const entry of raw as any[]) {
    const fn = entry?.function;
    if (!fn?.name) continue;
    calls.push({
      id: String(entry.id ?? `call_${calls.length}`),
      name: String(fn.name),
      // The model may emit invalid JSON; keep the string, do not parse.
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }
  return calls.length ? calls : undefined;
}

/** Normalize OpenAI's finish_reason into the shared union. */
export function fromOpenAIFinishReason(raw: unknown): ChatResponseFinish {
  switch (raw) {
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    default:
      return "stop";
  }
}

type ChatResponseFinish = "stop" | "length" | "error" | "content_filter" | "tool_calls";

/**
 * Map one OpenAI-format stream chunk onto normalized events.
 *
 * Text arrives as `delta.content`. Tool calls arrive as `delta.tool_calls[]`
 * whose `function.arguments` is a **partial JSON fragment** split across chunks
 * (often the `name` and `id` arrive on the first fragment only), so each is
 * surfaced with its `index` for the consumer to concatenate.
 *
 * Note the `stream_options: {include_usage:true}` prerequisite: without it OpenAI
 * sends no usage in the stream at all.
 */
export function fromOpenAIStreamChunk(chunk: any): StreamEvent[] {
  const events: StreamEvent[] = [];
  const choice = chunk?.choices?.[0];
  const delta = choice?.delta;

  events.push(...fromOpenAIContent(delta?.content));

  /*
   * Reasoning deltas, under every name in the wild.
   *
   * This is an OpenAI-*compatible* surface, and compatible implementations each
   * invented their own field for chain-of-thought: DeepSeek uses
   * `reasoning_content`, OpenRouter and several others use `reasoning`, and some
   * emit `thinking`. None of them are in OpenAI's own schema, so all spellings
   * are accepted rather than betting on one.
   *
   * Emitted as `reasoning`, never as `text` — the UI renders it in its own
   * collapsible block, and mixing it into the answer would show the user a
   * model's scratchpad as if it were the reply.
   */
  const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? delta?.thinking;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    events.push({ type: "reasoning", delta: reasoning });
  }

  if (Array.isArray(delta?.tool_calls)) {
    for (const call of delta.tool_calls) {
      events.push({
        type: "tool_call",
        index: typeof call?.index === "number" ? call.index : 0,
        ...(call?.id ? { id: String(call.id) } : {}),
        ...(call?.function?.name ? { name: String(call.function.name) } : {}),
        ...(typeof call?.function?.arguments === "string"
          ? { argumentsDelta: call.function.arguments }
          : {}),
      });
    }
  }

  // Usage arrives on a final chunk that carries no choices.
  if (chunk?.usage) {
    events.push({
      type: "usage",
      usage: {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
        totalTokens: chunk.usage.total_tokens ?? 0,
        cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        cacheWriteTokens: 0,
      },
    });
  }

  if (choice?.finish_reason) {
    events.push({
      type: "done",
      finishReason: fromOpenAIFinishReason(choice.finish_reason),
      model: chunk?.model ?? "",
      id: chunk?.id ?? "",
    });
  }

  return events;
}
