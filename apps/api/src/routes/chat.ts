import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { providerService } from "../services/provider.js";

export const chatRoutes = new Hono();

// OpenAI-compatible chat completions endpoint
// POST /v1/chat/completions
chatRoutes.post("/chat/completions", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();

  const schema = z.object({
    model: z.string().min(1),
    messages: z.array(
      z.object({
        role: z.enum(["system", "user", "assistant", "tool"]),
        content: z.union([z.string(), z.null()]).optional(),
        tool_call_id: z.string().optional(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              type: z.literal("function").optional(),
              function: z.object({ name: z.string(), arguments: z.string() }),
            }),
          )
          .optional(),
      }),
    ).min(1),
    max_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    stream: z.boolean().optional(),
    tools: z
      .array(
        z.object({
          type: z.literal("function").optional(),
          function: z.object({
            name: z.string(),
            description: z.string().optional(),
            parameters: z.record(z.string(), z.unknown()).optional(),
          }),
        }),
      )
      .optional(),
    tool_choice: z
      .union([z.enum(["auto", "none", "required"]), z.object({ type: z.string(), function: z.object({ name: z.string() }) })])
      .optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    // OpenAI tool definitions are wrapped in `{type:"function", function:{…}}`;
    // the normalized core stores the bare definition.
    const tools = parsed.data.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));

    const toolChoice =
      typeof parsed.data.tool_choice === "string"
        ? parsed.data.tool_choice
        : parsed.data.tool_choice?.function?.name
          ? { name: parsed.data.tool_choice.function.name }
          : undefined;

    const response = await providerService.chat(userId, {
      model: parsed.data.model,
      messages: parsed.data.messages.map((m) => ({
        role: m.role,
        content: m.content ?? "",
        toolCallId: m.tool_call_id,
        toolCalls: m.tool_calls?.map((c) => ({
          id: c.id,
          name: c.function.name,
          arguments: c.function.arguments,
        })),
      })),
      maxTokens: parsed.data.max_tokens,
      temperature: parsed.data.temperature,
      stream: parsed.data.stream,
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
    });
    // Streaming: emit OpenAI `chat.completion.chunk` frames over SSE, terminated
    // by `data: [DONE]`. Tool-call arguments arrive as partial fragments and are
    // forwarded as such — the client concatenates by index.
    if (parsed.data.stream) {
      const model = parsed.data.model;
      const id = `chatcmpl-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      const encoder = new TextEncoder();

      const frame = (payload: unknown) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

      const body = new ReadableStream({
        async start(controller) {
          const chunk = (delta: unknown, finish: string | null = null) => ({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          });

          try {
            controller.enqueue(frame(chunk({ role: "assistant", content: "" })));

            for await (const event of providerService.chatStream(userId, {
              model,
              messages: parsed.data.messages.map((m) => ({
                role: m.role,
                content: m.content ?? "",
                toolCallId: m.tool_call_id,
                toolCalls: m.tool_calls?.map((c) => ({
                  id: c.id,
                  name: c.function.name,
                  arguments: c.function.arguments,
                })),
              })),
              maxTokens: parsed.data.max_tokens,
              temperature: parsed.data.temperature,
              ...(tools?.length ? { tools } : {}),
              ...(toolChoice ? { toolChoice } : {}),
            })) {
              if (event.type === "text") {
                controller.enqueue(frame(chunk({ content: event.delta })));
              } else if (event.type === "tool_call") {
                controller.enqueue(
                  frame(
                    chunk({
                      tool_calls: [
                        {
                          index: event.index,
                          ...(event.id ? { id: event.id } : {}),
                          type: "function",
                          function: {
                            ...(event.name ? { name: event.name } : {}),
                            ...(event.argumentsDelta ? { arguments: event.argumentsDelta } : {}),
                          },
                        },
                      ],
                    }),
                  ),
                );
              } else if (event.type === "done") {
                controller.enqueue(frame(chunk({}, event.finishReason)));
                if (event.usage) {
                  controller.enqueue(
                    frame({
                      id,
                      object: "chat.completion.chunk",
                      created,
                      model,
                      choices: [],
                      usage: {
                        prompt_tokens: event.usage.inputTokens,
                        completion_tokens: event.usage.outputTokens,
                        total_tokens: event.usage.totalTokens,
                      },
                    }),
                  );
                }
              }
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          } catch (err: any) {
            controller.enqueue(frame({ error: { message: err?.message ?? "stream failed" } }));
          } finally {
            controller.close();
          }
        },
      });

      return new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    return c.json({
      id: response.id,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: response.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            // OpenAI sends null (not "") for a turn that only called tools.
            content: response.toolCalls?.length ? null : response.content,
            ...(response.toolCalls?.length
              ? {
                  tool_calls: response.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: response.finishReason,
        },
      ],
      usage: {
        prompt_tokens: response.usage.inputTokens,
        completion_tokens: response.usage.outputTokens,
        total_tokens: response.usage.totalTokens,
      },
      waypoint: {
        provider: response.provider,
        latency_ms: response.latencyMs,
      },
    });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "PROVIDER_ERROR", message: err.message } },
      502,
    );
  }
});
