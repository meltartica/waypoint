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
