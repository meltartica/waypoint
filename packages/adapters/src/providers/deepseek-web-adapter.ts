import axios from "axios";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";

export class DeepSeekWebAdapter implements ProviderAdapter {
  name = "deepseek_web" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    // DeepSeek Web uses session cookies instead of API keys
    // This adapter uses the web API endpoint with browser session tokens
    const baseURL = "https://chat.deepseek.com/api/v0";
    const start = Date.now();

    const response = await axios.post(
      `${baseURL}/chat/completions`,
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: false,
      },
      {
        headers: {
          Cookie: account.sessionCookie ?? "",
          Authorization: account.sessionToken ? `Bearer ${account.sessionToken}` : "",
          "Content-Type": "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
      },
    );

    const data = response.data;
    const choice = data.choices?.[0];
    const usage: TokenUsage = {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      totalTokens: data.usage?.total_tokens ?? 0,
    };

    return {
      id: data.id ?? `deepseek-web-${Date.now()}`,
      provider: "deepseek_web",
      model: request.model,
      content: choice?.message?.content ?? "",
      finishReason: (choice?.finish_reason as any) ?? "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!(account.sessionCookie || account.sessionToken);
  }
}
