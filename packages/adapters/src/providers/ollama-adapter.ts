import axios from "axios";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";

export class OllamaAdapter implements ProviderAdapter {
  name = "ollama" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const baseURL = account.endpoint ?? "http://localhost:11434";
    const start = Date.now();

    const response = await axios.post(`${baseURL}/api/chat`, {
      model: request.model,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      options: {
        num_predict: request.maxTokens,
        temperature: request.temperature,
      },
    });

    const data = response.data;
    const usage: TokenUsage = {
      inputTokens: data.prompt_eval_count ?? 0,
      outputTokens: data.eval_count ?? 0,
      totalTokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
    };

    return {
      id: `ollama-${Date.now()}`,
      provider: "ollama",
      model: data.model,
      content: data.message?.content ?? "",
      finishReason: "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    // Ollama doesn't need an API key, just a reachable endpoint
    try {
      const baseURL = account.endpoint ?? "http://localhost:11434";
      await axios.get(`${baseURL}/api/tags`, { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
}
