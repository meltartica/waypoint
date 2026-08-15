import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { providerService } from "../services/provider.js";
import type { PipelineMode } from "@waypoint/adapters";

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
        role: z.enum(["system", "user", "assistant"]),
        content: z.string(),
      }),
    ).min(1),
    max_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    stream: z.boolean().optional(),
    compression: z.enum(["off", "on"]).optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    const compressionMode = (parsed.data.compression ?? "on") as PipelineMode;

    const response = await providerService.chat(
      userId,
      {
        model: parsed.data.model,
        messages: parsed.data.messages,
        maxTokens: parsed.data.max_tokens,
        temperature: parsed.data.temperature,
        stream: parsed.data.stream,
      },
      compressionMode,
    );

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
            content: response.content,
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
        compression: response.compression,
      },
    });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "PROVIDER_ERROR", message: err.message } },
      502,
    );
  }
});
