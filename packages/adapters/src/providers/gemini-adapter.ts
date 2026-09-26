import { GoogleGenerativeAI } from "@google/generative-ai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  TokenUsage,
} from "@waypoint/types";
// Gemini has no image path in this adapter yet, so a multimodal body is flattened
// to its text. The gateway only sends text here because `modelCapabilities`
// gates image delivery on the target model's advertised modalities.
import { contentToText } from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";

export class GeminiAdapter implements ProviderAdapter {
  name = "google" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const genAI = new GoogleGenerativeAI(account.apiKey ?? "");
    const model = genAI.getGenerativeModel({ model: request.model });
    const start = Date.now();

    // Convert messages to Gemini format
    const systemMsg = request.messages.find((m) => m.role === "system");
    const history = request.messages
      .filter((m) => m.role !== "system")
      .slice(0, -1)
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: contentToText(m.content) }],
      }));

    const lastMsg = request.messages.filter((m) => m.role !== "system").slice(-1)[0];

    const chat = model.startChat({
      history: history as any,
      ...(systemMsg && {
        systemInstruction: { role: "system", parts: [{ text: contentToText(systemMsg.content) }] },
      }),
    });

    const result = await chat.sendMessage(lastMsg ? contentToText(lastMsg.content) : "");
    const response = result.response;
    const text = response.text();
    const usageMeta = response.usageMetadata;

    const usage: TokenUsage = {
      inputTokens: usageMeta?.promptTokenCount ?? 0,
      outputTokens: usageMeta?.candidatesTokenCount ?? 0,
      totalTokens: usageMeta?.totalTokenCount ?? 0,
    };

    return {
      id: `gemini-${Date.now()}`,
      provider: "google",
      model: request.model,
      content: text,
      finishReason: "stop",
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
