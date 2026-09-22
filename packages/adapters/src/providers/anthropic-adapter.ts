import Anthropic from "@anthropic-ai/sdk";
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
  fromAnthropicStopReason,
  fromAnthropicToolCalls,
  toAnthropicMessages,
  toAnthropicToolChoice,
  toAnthropicTools,
} from "../anthropic-compat.js";

export class AnthropicAdapter implements ProviderAdapter {
  name = "anthropic" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new Anthropic({ apiKey: account.apiKey ?? undefined });
    const start = Date.now();

    // Separate system message from conversation messages
    const systemMsg = request.messages.find((m) => m.role === "system");
    const conversationMsgs = request.messages.filter((m) => m.role !== "system");

    const tools = toAnthropicTools(request);
    const toolChoice = toAnthropicToolChoice(request.toolChoice);

    const response = await client.messages.create({
      model: request.model,
      max_tokens: request.maxTokens ?? 4096,
      system: systemMsg?.content,
      messages: toAnthropicMessages(conversationMsgs) as any,
      temperature: request.temperature,
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
    });

    const textBlock = response.content.find((b) => b.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    const usage: TokenUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      // The SDK already returns these; they were being discarded.
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };

    const toolCalls = fromAnthropicToolCalls(response.content);

    return {
      id: response.id,
      provider: "anthropic",
      model: response.model,
      content: textBlock?.text ?? "",
      finishReason: fromAnthropicStopReason(response.stop_reason),
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = new Anthropic({ apiKey: account.apiKey ?? undefined });
    const systemMsg = request.messages.find((m) => m.role === "system");
    const conversationMsgs = request.messages.filter((m) => m.role !== "system");

    const stream = client.messages.stream({
      model: request.model,
      max_tokens: request.maxTokens ?? 4096,
      system: systemMsg?.content,
      messages: conversationMsgs.map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
      temperature: request.temperature,
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield {
          id: "",
          delta: event.delta.text,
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
