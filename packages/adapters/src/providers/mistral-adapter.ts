import axios from "axios";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";

export class MistralAdapter implements ProviderAdapter {
  name = "mistral" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const baseURL = account.endpoint ?? "https://api.mistral.ai/v1";
    const start = Date.now();

    const response = await axios.post(
      `${baseURL}/chat/completions`,
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
      },
      {
        headers: {
          Authorization: `Bearer ${account.apiKey}`,
          "Content-Type": "application/json",
        },
      },
    );

    const data = response.data;
    const choice = data.choices[0];
    const usage: TokenUsage = {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      totalTokens: data.usage?.total_tokens ?? 0,
    };

    return {
      id: data.id,
      provider: "mistral",
      model: data.model,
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
