import OpenAI from "openai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";
import { toOpenAIContent } from "../openai-compat.js";

export class XiaomiMiMoAdapter implements ProviderAdapter {
  name = "xiaomi_mimo" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? "https://api.xiaomi.com/v1",
    });
    const start = Date.now();

    const response = await client.chat.completions.create({
      model: request.model,
      // OpenAI wire format, so image parts map straight through.
      messages: request.messages.map((m) => ({ role: m.role as any, content: toOpenAIContent(m.content) })),
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      stream: false,
    });

    const choice = response.choices[0];
    const usage: TokenUsage = {
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
    };

    return {
      id: response.id,
      provider: "xiaomi_mimo",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: (choice.finish_reason as any) ?? "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
