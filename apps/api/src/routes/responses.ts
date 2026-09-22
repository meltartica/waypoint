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
      // A tool result comes back as its own input item type.
      if (item?.type === "function_call_output") {
        messages.push({
          role: "tool",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
          toolCallId: item.call_id ?? "",
        });
        continue;
      }

      // An assistant turn that called tools is replayed as function_call items.
      if (item?.type === "function_call") {
        messages.push({
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: item.call_id ?? item.id ?? "call_0",
              name: item.name ?? "",
              arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
            },
          ],
        });
        continue;
      }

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

  // FunctionTool: `{type:"function", name, parameters, strict}`.
  const tools = Array.isArray(body.tools)
    ? body.tools
        .filter((t: any) => t?.type === "function" && t?.name)
        .map((t: any) => ({
          name: t.name as string,
          description: t.description as string | undefined,
          parameters: t.parameters as Record<string, unknown> | undefined,
        }))
    : undefined;

  try {
    // Streaming: named SSE events (response.created → output_text.delta →
    // response.completed).
    if (body.stream) {
      const encoder = new TextEncoder();
      const id = `resp_${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      const sse = (event: string, data: unknown) =>
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      const stream = new ReadableStream({
        async start(controller) {
          let text = "";
          let usage: any = null;

          try {
            controller.enqueue(
              sse("response.created", {
                type: "response.created",
                response: {
                  id,
                  object: "response",
                  created_at: created,
                  status: "in_progress",
                  model: body.model,
                  output: [],
                },
              }),
            );

            for await (const event of providerService.chatStream(userId, {
              model: body.model,
              messages,
              maxTokens,
              temperature: typeof body.temperature === "number" ? body.temperature : undefined,
              ...(tools?.length ? { tools } : {}),
              ...(body.tool_choice === "none" ? { toolChoice: "none" as const } : {}),
            })) {
              if (event.type === "text") {
                text += event.delta;
                controller.enqueue(
                  sse("response.output_text.delta", {
                    type: "response.output_text.delta",
                    item_id: `msg_${id}`,
                    output_index: 0,
                    content_index: 0,
                    delta: event.delta,
                  }),
                );
              } else if (event.type === "usage") {
                usage = event.usage;
              } else if (event.type === "done") {
                controller.enqueue(
                  sse("response.completed", {
                    type: "response.completed",
                    response: {
                      id,
                      object: "response",
                      created_at: created,
                      status: "completed",
                      model: event.model || body.model,
                      output: text
                        ? [
                            {
                              type: "message",
                              id: `msg_${id}`,
                              status: "completed",
                              role: "assistant",
                              content: [{ type: "output_text", text, annotations: [] }],
                            },
                          ]
                        : [],
                      output_text: text,
                      usage: usage
                        ? {
                            input_tokens: usage.inputTokens,
                            output_tokens: usage.outputTokens,
                            total_tokens: usage.totalTokens,
                          }
                        : null,
                    },
                  }),
                );
              }
            }
          } catch (err: any) {
            controller.enqueue(
              sse("error", { type: "error", message: err?.message ?? "stream failed" }),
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
          Connection: "keep-alive",
        },
      });
    }

    // `tool_choice:"required"` is a Responses-API concept that OpenAI-compatible
    // chat endpoints (opencode-go, deepseek, …) reject outright with a 400, which
    // surfaces as "all providers exhausted". Downgrade it to "auto" so a request
    // that merely insists on tools still succeeds rather than failing upstream.
    const requestedChoice = body.tool_choice;
    const toolChoice =
      requestedChoice === "required"
        ? "auto"
        : requestedChoice === "auto" || requestedChoice === "none"
          ? requestedChoice
          : undefined;

    const response = await providerService.chat(userId, {
      model: body.model,
      messages,
      maxTokens,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      stream: false,
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
    });

    const created = Math.floor(Date.now() / 1000);
    const messageId = `msg_${response.id}`;

    // Built to the full `Response` shape from the OpenAI SDK's type definitions.
    // Required fields are always present; nullable ones are explicit `null`
    // rather than omitted, since strict clients distinguish the two.
    return c.json({
      id: `resp_${response.id}`,
      object: "response",
      created_at: created,
      completed_at: created,
      status: "completed",
      model: response.model,
      output: [
        // A tool call is a `function_call` output item alongside any message.
        ...(response.toolCalls ?? []).map((call) => ({
          type: "function_call" as const,
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
          id: `fc_${call.id}`,
          status: "completed" as const,
        })),
        ...(response.content
          ? [
              {
                type: "message" as const,
                id: messageId,
                status: "completed" as const,
                role: "assistant" as const,
                content: [{ type: "output_text" as const, text: response.content, annotations: [] }],
              },
            ]
          : []),
      ],
      // Convenience field the SDKs also expose.
      output_text: response.content,
      error: null,
      incomplete_details: null,
      instructions: typeof body.instructions === "string" ? body.instructions : null,
      metadata: body.metadata ?? null,
      parallel_tool_calls: true,
      temperature: typeof body.temperature === "number" ? body.temperature : null,
      top_p: typeof body.top_p === "number" ? body.top_p : null,
      tool_choice: body.tool_choice ?? "auto",
      tools: Array.isArray(body.tools) ? body.tools : [],
      max_output_tokens: maxTokens ?? null,
      previous_response_id: body.previous_response_id ?? null,
      reasoning: null,
      service_tier: "default",
      // `ResponseUsage` declares both detail objects as required.
      usage: {
        input_tokens: response.usage.inputTokens,
        input_tokens_details: { cached_tokens: response.usage.cacheReadTokens ?? 0 },
        output_tokens: response.usage.outputTokens,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: response.usage.totalTokens,
      },
    });
  } catch (err: any) {
    return protocolError(c, "openai", err?.message ?? "Upstream provider error.", 502);
  }
});
