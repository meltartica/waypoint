import { GoogleGenerativeAI } from "@google/generative-ai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  StreamEvent,
  TokenUsage,
} from "@waypoint/types";
// Gemini has no image path in this adapter yet, so a multimodal body is flattened
// to its text. The gateway only sends text here because `modelCapabilities`
// gates image delivery on the target model's advertised modalities.
import { contentToText } from "@waypoint/types";
import { TokenCounter } from "../../token-counter.js";

export class GeminiAdapter implements ProviderAdapter {
  name = "google" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const genAI = new GoogleGenerativeAI(account.apiKey ?? "");
    const model = genAI.getGenerativeModel(
      { model: request.model },
      // The Google SDK takes custom headers on the model, not the client.
      account.customHeaders ? { customHeaders: account.customHeaders } : undefined,
    );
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

    // The caller's disconnect cancels the upstream generation.
    const result = await chat.sendMessage(lastMsg ? contentToText(lastMsg.content) : "", {
      signal: request.signal,
    });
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

  /**
   * Streaming.
   *
   * `generateContentStream` rather than `sendMessage`: the streaming call yields a
   * chunk per SSE frame, and each frame can carry text, REASONING and a function
   * call, all of which have to be mapped or they are silently dropped. Before this
   * existed, `chatStream` fell back to `chat()` and delivered the whole answer at
   * once after the full generation - the original "stuck on processing" symptom.
   *
   * Three mappings worth naming, because a route that never sees them compiles
   * perfectly:
   *
   *  - **`thought: true` parts are reasoning, not text.** Gemini 2.5+ emits the
   *    model's scratchpad as ordinary parts with that flag; folding them into the
   *    visible answer would show a user the model's private working.
   *  - **Function calls arrive COMPLETE, not as fragments.** Unlike OpenAI's
   *    `arguments` deltas, Gemini sends the whole `functionCall`, so one event per
   *    call with `argumentsDelta` carrying the full JSON - which is what the
   *    `index`-keyed accumulator in `chatStream` expects as its completion.
   *  - **Usage arrives on the last frames.** It is emitted as it appears; the router
   *    keeps the last one, so an early frame with partial counts cannot win.
   */
  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const genAI = new GoogleGenerativeAI(account.apiKey ?? "");
    const model = genAI.getGenerativeModel(
      { model: request.model },
      {
        // The endpoint override from `ProviderConfig` applies to Gemini as well; the
        // SDK takes it per model, not on the client.
        ...(account.endpoint ? { baseUrl: account.endpoint } : {}),
        ...(account.customHeaders ? { customHeaders: account.customHeaders } : {}),
      },
    );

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

    const result = await chat.sendMessageStream(lastMsg ? contentToText(lastMsg.content) : "", {
      signal: request.signal,
    });

    const id = `gemini-${Date.now()}`;
    let toolIndex = 0;

    for await (const chunk of result.stream) {
      const events: StreamEvent[] = [];
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];

      for (const part of parts) {
        if (typeof (part as any).text === "string" && (part as any).text !== "") {
          // A thought is reasoning; anything else is the answer.
          if ((part as any).thought === true) events.push({ type: "reasoning", delta: (part as any).text });
          else events.push({ type: "text", delta: (part as any).text });
        }
        const call = (part as any).functionCall;
        if (call?.name) {
          events.push({
            type: "tool_call",
            index: toolIndex++,
            id: `gemini-call-${toolIndex}`,
            name: call.name,
            argumentsDelta: JSON.stringify(call.args ?? {}),
          });
        }
      }

      const meta = chunk.usageMetadata;
      if (meta) {
        events.push({
          type: "usage",
          usage: {
            inputTokens: meta.promptTokenCount ?? 0,
            outputTokens: meta.candidatesTokenCount ?? 0,
            totalTokens: meta.totalTokenCount ?? 0,
          },
        });
      }

      if (events.length) yield { id, events };
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
