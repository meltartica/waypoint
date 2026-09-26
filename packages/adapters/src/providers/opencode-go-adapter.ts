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
import { opencodeHeaders, opencodeSessionId } from "../opencode-session.js";
import {
  fromOpenAIFinishReason,
  fromOpenAIStreamChunk,
  fromOpenAIToolCalls,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
} from "../openai-compat.js";

export class OpenCodeGoAdapter implements ProviderAdapter {
  name = "opencode_go" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? "https://opencode.ai/zen/go/v1",
      // Go needs a stable session id per conversation for routing + prompt caching.
      defaultHeaders: opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? "")),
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
      provider: "opencode_go",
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
      baseURL: account.endpoint ?? "https://opencode.ai/zen/go/v1",
      defaultHeaders: opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? "")),
    });

    const tools = toOpenAITools(request);
    const toolChoice = toOpenAIToolChoice(request.toolChoice);

    const stream = await client.chat.completions.create({
      model: request.model,
      messages: toOpenAIMessages(request.messages) as any,
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      stream: true,
      stream_options: { include_usage: true },
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
    });

    for await (const chunk of stream) {
      const events = fromOpenAIStreamChunk(chunk);
      if (events.length) yield { id: chunk.id, events };
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
