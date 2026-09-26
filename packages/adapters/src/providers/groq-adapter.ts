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
import { fromOpenAIStreamChunk , toOpenAIContent} from "../openai-compat.js";

/**
 * Groq's API is OpenAI-compatible, so this uses the OpenAI SDK against Groq's
 * endpoint (same approach as the DeepSeek adapter).
 *
 * Note: the `groq` npm package is NOT this API's client — it is a tagged-template
 * query library (groq 5.31.2 exports `groq as default`, used as a template tag),
 * so `new Groq({apiKey})` could never have worked.
 */
const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export class GroqAdapter implements ProviderAdapter {
  name = "groq" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? GROQ_BASE_URL,
    });
    const start = Date.now();

    const response = await client.chat.completions.create({
      model: request.model,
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
      provider: "groq",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: (choice.finish_reason as any) ?? "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = new OpenAI({
      apiKey: account.apiKey ?? undefined,
      baseURL: account.endpoint ?? GROQ_BASE_URL,
    });

    const stream = await client.chat.completions.create({
      model: request.model,
      messages: request.messages.map((m) => ({ role: m.role as any, content: toOpenAIContent(m.content) })),
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      stream: true,
    });

    for await (const chunk of stream) {
      const events = fromOpenAIStreamChunk(chunk);
      if (events.length) yield { id: (chunk as any).id, events };
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
