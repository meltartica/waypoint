import OpenAI from "openai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";
import {
  fromOpenAIFinishReason,
  fromOpenAIToolCalls,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
} from "../openai-compat.js";

export class DeepSeekAdapter implements ProviderAdapter {
  name = "deepseek" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? "https://api.deepseek.com/v1",
    });
    const start = Date.now();

    const tools = toOpenAITools(request);
    const toolChoice = toOpenAIToolChoice(request.toolChoice);

    const response = await client.chat.completions.create({
      model: request.model,
      messages: toOpenAIMessages(request.messages) as any,
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      stream: false,
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
    });

    const choice = response.choices[0];
    const usage: TokenUsage = {
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
      // DeepSeek reports prompt cache hits alongside prompt_tokens.
      cacheReadTokens: (response.usage as any)?.prompt_cache_hit_tokens ?? 0,
      cacheWriteTokens: 0,
    };

    const toolCalls = fromOpenAIToolCalls((choice.message as any)?.tool_calls);

    return {
      id: response.id,
      provider: "deepseek",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: fromOpenAIFinishReason(choice.finish_reason),
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? "https://api.deepseek.com/v1",
    });

    const stream = await client.chat.completions.create({
      model: request.model,
      messages: request.messages.map((m) => ({ role: m.role as any, content: m.content })),
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      stream: true,
    });

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content ?? "";
      if (delta) {
        yield {
          id: chunk.id,
          delta,
          finishReason: chunk.choices[0]?.finish_reason ?? undefined,
        };
      }
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
