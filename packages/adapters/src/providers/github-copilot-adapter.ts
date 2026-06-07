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

export class GitHubCopilotAdapter implements ProviderAdapter {
  name = "github_copilot" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.accessToken ?? account.apiKey,
      baseURL: "https://api.githubcopilot.com",
    });
    const start = Date.now();

    const response = await client.chat.completions.create({
      model: request.model,
      messages: request.messages.map((m) => ({ role: m.role as any, content: m.content })),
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
      provider: "github_copilot",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: (choice.finish_reason as any) ?? "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = new OpenAI({
      apiKey: account.accessToken ?? account.apiKey,
      baseURL: "https://api.githubcopilot.com",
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
    return !!(account.accessToken || account.apiKey);
  }
}
