import OpenAI from "openai";
import {
  contentToText,
  type ProviderAdapter,
  type ProviderName,
  type ChatRequest,
  type ChatResponse,
  type Account,
  type StreamChunk,
  type TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "./token-counter.js";
import { withCustomHeaders } from "./provider-headers.js";
import {
  fromOpenAIContent,
  fromOpenAIFinishReason,
  fromOpenAIStreamChunk,
  fromOpenAIToolCalls,
  toOpenAIContent,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
} from "./openai-compat.js";

/**
 * One adapter implementation for every provider that speaks OpenAI's
 * `/chat/completions` wire format.
 *
 * ## Why this exists
 *
 * Seven adapters used to be seven near-identical files (~24.6 KB) that differed
 * only in three booleans and a base URL: `openai`, `deepseek`, `groq`,
 * `mistral`, `xiaomi_mimo`, `opencode_zen`, `opencode_go`. Each carried its own
 * copy of the request body, the usage mapping and the stream loop, so a fix to
 * any of them (the `signal` pass-through, the cached-token mapping, the
 * reasoning delta) had to be applied seven times and silently drifted when it
 * was not.
 *
 * The three knobs below are the entire difference. Anything that needs more
 * than a boolean keeps its own adapter: `anthropic` and `google` have different
 * wire formats, `codex` needs four tool translations plus a `client_version`
 * query parameter, and `deepseek_web` parses an undocumented web API.
 */

export interface OpenAICompatibleOptions {
  /** The id this adapter registers as. */
  name: ProviderName;
  /**
   * Base URL used when the account stores none. `null` means "let the SDK pick
   * its own default", which is what `openai` does: the SDK already knows
   * `api.openai.com` and hardcoding it would only drift from the SDK.
   */
  defaultEndpoint?: string | null;
  /**
   * Send `tools` / `tool_choice` and read `tool_calls` back.
   *
   * Off for providers whose function calling is unreliable or unsupported
   * (Groq's older models, Xiaomi, Mistral): sending a `tools` array they do not
   * understand earns a 400 instead of an answer.
   */
  tools?: boolean;
  /**
   * Send multimodal content parts as-is (`image_url`) instead of flattening
   * them to text with `contentToText`.
   *
   * Off only for Mistral, which serves text and would reject an `image_url`
   * part. Note the gateway also gates images on the *model's* capability, so
   * this is a second line of defence rather than the primary one.
   */
  vision?: boolean;
  /**
   * Send `stream_options: { include_usage: true }` so the provider reports
   * token usage on the final stream chunk.
   *
   * Off where the provider does not document the parameter (Mistral, Groq,
   * Xiaomi): an unrecognised body field is a needless way to earn a 400, and
   * `chatStream` still accounts for the request with its local estimate.
   */
  streamUsage?: boolean;
  /**
   * Per-request headers beyond the credential, merged under the account's own
   * custom headers. OpenCode uses this to send a stable session id, which its
   * router needs for prompt caching.
   */
  headers?: (request: ChatRequest, account: Account) => Record<string, string> | undefined;
  /**
   * Which credential to send as the bearer, when `apiKey` is not it.
   *
   * A provider signed in through OAuth stores NO key: the bearer is the ID token in
   * `accessToken` (see `services/provider-oauth.ts` in the API). Defaulting to `apiKey` keeps every
   * keyed provider on the path it already had, and the fallback inside the option means an account
   * that has both still spends the key first.
   */
  authToken?: (account: Account) => string | undefined;
  /**
   * Per-request bearer override. OpenCode's free Zen models use the literal
   * `public` key from the official client, while paid models keep the account key.
   */
  apiKeyFor?: (request: ChatRequest, account: Account) => string | undefined;
  /**
   * Extra system message prepended ahead of the caller's messages for providers
   * that require their own prompt signature in the request body.
   */
  systemSignature?: (request: ChatRequest) => string | undefined;
  /** Extra tool definitions appended after the caller's (OpenCode free-tier tool marker). */
  extraTools?: (request: ChatRequest) => any[] | undefined;
  /**
   * OpenCode's own client does not send the OpenAI SDK's `x-stainless-*`
   * fingerprint headers; stripping them keeps the spoof wire-identical.
   */
  stripSdkHeaders?: boolean;
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly name: ProviderName;
  private readonly options: Required<Pick<OpenAICompatibleOptions, "tools" | "vision" | "streamUsage">> &
    OpenAICompatibleOptions;
  private readonly counter = new TokenCounter();

  constructor(options: OpenAICompatibleOptions) {
    this.name = options.name;
    this.options = {
      tools: false,
      vision: true,
      streamUsage: false,
      ...options,
    };
  }

  private client(request: ChatRequest, account: Account): OpenAI {
    const extra = this.options.headers?.(request, account);
    const fetchImpl = this.options.stripSdkHeaders
      ? (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          for (const name of [...headers.keys()]) {
            if (name.toLowerCase().startsWith("x-stainless-")) headers.delete(name);
          }
          return fetch(input, { ...init, headers });
        }
      : undefined;
    return new OpenAI({
      apiKey:
        this.options.apiKeyFor?.(request, account) ??
        (this.options.authToken ? this.options.authToken(account) : account.apiKey ?? undefined),
      ...(fetchImpl ? { fetch: fetchImpl as typeof fetch } : {}),
      ...(account.endpoint ?? this.options.defaultEndpoint
        ? { baseURL: account.endpoint ?? this.options.defaultEndpoint ?? undefined }
        : {}),
      // The PROVIDER's own headers win over the account's custom ones, which is
      // the precedence `withCustomHeaders` documents: a custom header must never
      // be able to shadow the session id this provider needs to route the call.
      defaultHeaders: withCustomHeaders(extra, account),
    });
  }

  /** The message array, flattened or multimodal depending on `vision`. */
  private messages(request: ChatRequest) {
    const messages = this.options.vision
      ? (toOpenAIMessages(request.messages) as any)
      : request.messages.map((m) => ({ role: m.role, content: contentToText(m.content) }));
    const signature = this.options.systemSignature?.(request);
    return signature ? [{ role: "system", content: signature }, ...messages] : messages;
  }

  /** Tool fields, omitted entirely when the provider does not take them. */
  private toolFields(request: ChatRequest) {
    if (!this.options.tools) return {};
    const tools = [
      ...(toOpenAITools(request) ?? []),
      ...(this.options.extraTools?.(request) ?? []),
    ];
    const toolChoice = toOpenAIToolChoice(request.toolChoice);
    return {
      ...(tools.length ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
    };
  }

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    // OpenCode's free tier rejects non-streaming requests; buffer its stream for non-stream callers.
    if (this.options.systemSignature?.(request)) return this.chatFromStream(request, account);
    const start = Date.now();

    const response = await this.client(request, account).chat.completions.create(
      {
        model: request.model,
        messages: this.messages(request),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        top_p: request.topP,
        stream: false,
        // `as any`: the SDK's union omits values models.dev publishes ("max").
        ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort as any } : {}),
        ...this.toolFields(request),
      },
      // The caller's disconnect must cancel the upstream generation, not just
      // stop us reading it. See `ChatRequest.signal`.
      { signal: request.signal },
    );

    const choice = response.choices[0];
    const usage: TokenUsage = {
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
      // Providers that cache prompt tokens report them as a SUBSET of
      // `prompt_tokens`. Reporting is harmless where the field is absent (0)
      // and where the provider does not bill cache separately: `pricing.ts`
      // decides whether to subtract it, not this adapter.
      cacheReadTokens: (response.usage as any)?.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
    };

    const toolCalls = this.options.tools
      ? fromOpenAIToolCalls((choice.message as any)?.tool_calls)
      : undefined;
    const content = fromOpenAIContent((choice.message as any)?.content)
      .filter((event) => event.type === "text")
      .map((event) => event.delta)
      .join("");

    return {
      id: response.id,
      provider: this.name,
      model: response.model,
      content,
      finishReason: fromOpenAIFinishReason(choice.finish_reason),
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  private async chatFromStream(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const start = Date.now();
    let id = "";
    let model = request.model;
    let content = "";
    let finishReason: ChatResponse["finishReason"] = "stop";
    let usage: ChatResponse["usage"] = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const pending = new Map<number, { id?: string; name?: string; arguments: string }>();
    for await (const chunk of this.stream(request, account)) {
      if (!id) id = chunk.id;
      for (const event of chunk.events) {
        if (event.type === "text") content += event.delta;
        else if (event.type === "tool_call") {
          const entry = pending.get(event.index) ?? { arguments: "" };
          if (event.id) entry.id = event.id;
          if (event.name) entry.name = event.name;
          entry.arguments += event.argumentsDelta ?? "";
          pending.set(event.index, entry);
        } else if (event.type === "usage") usage = event.usage;
        else if (event.type === "done") {
          finishReason = event.finishReason;
          if (event.model) model = event.model;
          if (event.id) id = event.id;
          if (event.usage) usage = event.usage;
        }
      }
    }
    const toolCalls = this.options.tools
      ? [...pending.entries()]
          .sort(([a], [b]) => a - b)
          .flatMap(([index, entry]) =>
            entry.name
              ? [{ id: entry.id ?? `call_${index}`, name: entry.name, arguments: entry.arguments }]
              : [],
          )
      : [];
    return {
      id,
      provider: this.name,
      model,
      content,
      finishReason,
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls.length ? { toolCalls } : {}),
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const stream = await this.client(request, account).chat.completions.create(
      {
        model: request.model,
        messages: this.messages(request),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: true,
        // `as any`: the SDK's union omits values models.dev publishes ("max").
        ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort as any } : {}),
        ...(this.options.streamUsage ? { stream_options: { include_usage: true } } : {}),
        ...this.toolFields(request),
      },
      { signal: request.signal },
    );

    for await (const chunk of stream) {
      const events = fromOpenAIStreamChunk(chunk);
      if (events.length) yield { id: chunk.id, events };
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
