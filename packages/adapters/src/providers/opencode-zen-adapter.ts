import OpenAI from "openai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";
import { opencodeHeaders, opencodeSessionId } from "../opencode-session.js";
import {
  fromOpenAIFinishReason,
  fromOpenAIToolCalls,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
} from "../openai-compat.js";

export class OpenCodeZenAdapter implements ProviderAdapter {
  name = "opencode_zen" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? "https://opencode.ai/zen/v1",
      // Zen needs a stable session id per conversation for routing + prompt caching.
      defaultHeaders: opencodeHeaders(opencodeSessionId(request, account.userId)),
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
    };

    const toolCalls = fromOpenAIToolCalls((choice.message as any)?.tool_calls);

    return {
      id: response.id,
      provider: "opencode_zen",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: fromOpenAIFinishReason(choice.finish_reason),
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
