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

export class AnthropicAdapter implements ProviderAdapter {
  name = "anthropic" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new Anthropic({ apiKey: account.apiKey ?? undefined });
    const start = Date.now();

    // Separate system message from conversation messages
    const systemMsg = request.messages.find((m) => m.role === "system");
    const conversationMsgs = request.messages.filter((m) => m.role !== "system");

    const response = await client.messages.create({
      model: request.model,
      max_tokens: request.maxTokens ?? 4096,
      system: systemMsg?.content,
      messages: conversationMsgs.map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
      temperature: request.temperature,
    });

    const textBlock = response.content.find((b) => b.type === "text");
    const usage: TokenUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      // The SDK already returns these; they were being discarded.
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };

    return {
      id: response.id,
      provider: "anthropic",
      model: response.model,
      content: textBlock?.text ?? "",
      finishReason: response.stop_reason === "end_turn" ? "stop" : "length",
      usage,
      latencyMs: Date.now() - start,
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
