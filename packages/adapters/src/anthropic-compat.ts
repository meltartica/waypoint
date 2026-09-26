// `contentToText` is a VALUE, so it needs a plain import — mixing it into the
// `import type` block compiles the declaration away and fails at the call site.
import { contentToText, type ChatRequest, type Message, type ToolCall, type ToolChoice } from "@waypoint/types";

/**
 * Mapping for the Anthropic Messages wire format, which differs structurally
 * from OpenAI's:
 *
 *  - tool definitions use `input_schema` (not `parameters`), with no `type` wrapper
 *  - a requested call is a `tool_use` **content block**, not a `tool_calls` array
 *  - a call result is a `tool_result` block inside a **user** message, not a
 *    separate `tool` role
 *  - `tool_choice` is `{type:"auto"|"any"|"tool"|"none"}`, not "required"/"none"
 *  - `stop_reason` is `"tool_use"` for a tool call, and has more values than the
 *    shared union (max_tokens, stop_sequence, refusal, pause_turn)
 */

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content?: string; is_error?: boolean };

export function toAnthropicTools(request: ChatRequest) {
  if (!request.tools?.length) return undefined;
  return request.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: (tool.parameters ?? { type: "object", properties: {} }) as any,
  }));
}

export function toAnthropicToolChoice(choice: ToolChoice | undefined) {
  if (!choice) return undefined;
  if (choice === "auto") return { type: "auto" as const };
  if (choice === "none") return { type: "none" as const };
  // Anthropic has no "required"; "any" is the closest equivalent.
  if (choice === "required") return { type: "any" as const };
  return { type: "tool" as const, name: choice.name };
}

/**
 * Convert normalized messages into Anthropic messages.
 *
 * Tool results must be folded into a user turn: a normalized `role:"tool"`
 * message becomes `{role:"user", content:[{type:"tool_result", …}]}`.
 */
export function toAnthropicMessages(messages: Message[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      const block: AnthropicBlock = {
        type: "tool_result",
        tool_use_id: m.toolCallId ?? "",
        content: contentToText(m.content),
      };
      return { role: "user" as const, content: [block] };
    }

    if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks: AnthropicBlock[] = [];
      if (contentToText(m.content)) blocks.push({ type: "text", text: contentToText(m.content) });
      for (const call of m.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          // Anthropic expects a structured object; parse the stored JSON string.
          input: safeParse(call.arguments),
        });
      }
      return { role: "assistant" as const, content: blocks };
    }

    return {
      role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: contentToText(m.content),
    };
  });
}

/** Models emit invalid JSON often enough that a failed parse must not throw. */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Read `tool_use` blocks into normalized calls, re-serializing `input`. */
export function fromAnthropicToolCalls(content: unknown): ToolCall[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const calls: ToolCall[] = [];
  for (const block of content as AnthropicBlock[]) {
    if (block?.type !== "tool_use") continue;
    calls.push({
      id: block.id,
      name: block.name,
      // The shared representation keeps arguments as a JSON string.
      arguments: JSON.stringify(block.input ?? {}),
    });
  }
  return calls.length ? calls : undefined;
}

export function fromAnthropicStopReason(
  raw: unknown,
): "stop" | "length" | "error" | "content_filter" | "tool_calls" {
  switch (raw) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    // "pause_turn" and anything unknown: the response was usable but incomplete.
    default:
      return "stop";
  }
}
