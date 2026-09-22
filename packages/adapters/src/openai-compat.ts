import type { ChatRequest, Message, ToolCall, ToolChoice } from "@waypoint/types";

/**
 * Shared mapping for providers that speak the OpenAI Chat Completions wire
 * format (openai, deepseek, groq, mistral, opencode zen/go). They differ only in
 * auth and base URL, so the tool/message translation is identical.
 */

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

    return { role: m.role as "system" | "user" | "assistant", content: m.content };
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
