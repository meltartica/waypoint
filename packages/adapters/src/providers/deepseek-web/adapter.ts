import axios from "axios";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  StreamEvent,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../../token-counter.js";
import { withCustomHeadersInline } from "../../provider-headers.js";

export class DeepSeekWebAdapter implements ProviderAdapter {
  name = "deepseek_web" as const;
  private counter = new TokenCounter();

  /**
   * The web API's base.
   *
   * `account.endpoint` wins, which it did not before: the URL was hardcoded, so a
   * `ProviderConfig` override for this provider was silently ignored - the same
   * "documented, editable, read by nothing" shape as the decorative switches.
   */
  private baseUrl(account: Account): string {
    return account.endpoint ?? "https://chat.deepseek.com/api/v0";
  }

  private headers(account: Account) {
    return withCustomHeadersInline(
      {
        Cookie: account.sessionCookie ?? "",
        Authorization: account.sessionToken ? `Bearer ${account.sessionToken}` : "",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      account,
    );
  }

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    // DeepSeek Web uses session cookies instead of API keys
    // This adapter uses the web API endpoint with browser session tokens
    const start = Date.now();

    const response = await axios.post(
      `${this.baseUrl(account)}/chat/completions`,
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: false,
      },
      {
        headers: this.headers(account),
        // The caller's disconnect cancels the upstream generation.
        signal: request.signal,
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

  /**
   * Streaming, with a fallback that keeps the caller informed either way.
   *
   * ## Why the parsing is defensive
   *
   * This endpoint is the provider's **web** API, not a published streaming contract,
   * and there is no credential for it on this instance to verify against. So the
   * parser accepts what such an endpoint realistically sends - SSE `data:` lines
   * carrying OpenAI-shaped deltas, an optional `[DONE]` - and, when the body turns
   * out to be a single JSON object instead (the provider ignoring `stream: true`), it
   * emits that content as one `text` event rather than producing an empty answer.
   *
   * Getting that wrong in the other direction is what makes this worth the care: an
   * adapter that assumed SSE would silently deliver nothing at all on a non-SSE
   * response, which looks like a broken model rather than a broken parser.
   */
  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const response = await axios.post(
      `${this.baseUrl(account)}/chat/completions`,
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: true,
      },
      {
        headers: this.headers(account),
        signal: request.signal,
        responseType: "stream",
        // Streaming responses are not JSON; without this axios would try to parse
        // them and fail before the first frame.
        transformResponse: (value) => value,
      },
    );

    const id = `deepseek-web-${Date.now()}`;
    let buffer = "";
    let emitted = false;
    let sawFrames = false;

    const parseLine = (line: string): StreamEvent[] => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) return [];
      const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
      if (payload === "[DONE]") return [];
      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        // A partial line that landed mid-frame; it stays in the buffer.
        return [];
      }
      sawFrames = true;
      const events: StreamEvent[] = [];
      const delta = parsed?.choices?.[0]?.delta ?? parsed?.choices?.[0]?.message;
      if (typeof delta?.content === "string" && delta.content !== "") {
        events.push({ type: "text", delta: delta.content });
      }
      // Some gateways expose a reasoning channel; passing it through costs nothing
      // and dropping it would silently discard a scratchpad.
      if (typeof delta?.reasoning_content === "string" && delta.reasoning_content !== "") {
        events.push({ type: "reasoning", delta: delta.reasoning_content });
      }
      if (parsed?.usage) {
        events.push({
          type: "usage",
          usage: {
            inputTokens: parsed.usage.prompt_tokens ?? 0,
            outputTokens: parsed.usage.completion_tokens ?? 0,
            totalTokens: parsed.usage.total_tokens ?? 0,
          },
        });
      }
      return events;
    };

    for await (const chunk of response.data as AsyncIterable<Buffer>) {
      buffer += chunk.toString("utf8");
      // Frames are newline-delimited; anything after the last newline is partial.
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const events = parseLine(line);
        if (events.length) {
          emitted = true;
          yield { id, events };
        }
      }
    }
    if (buffer.trim()) {
      const events = parseLine(buffer);
      if (events.length) {
        emitted = true;
        yield { id, events };
      }
    }

    /*
     * The body never produced a frame: it was a single JSON object. Emit its content
     * so the caller gets the answer, which is the difference between "this provider
     * does not stream" and "this provider returned nothing".
     */
    if (!sawFrames && !emitted) {
      try {
        const whole = JSON.parse(buffer || "{}");
        const content = whole?.choices?.[0]?.message?.content;
        if (typeof content === "string" && content !== "") yield { id, events: [{ type: "text", delta: content }] };
      } catch {
        // Nothing usable arrived at all; the caller sees an empty stream, and the
        // request row records the outcome.
      }
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!(account.sessionCookie || account.sessionToken);
  }
}
