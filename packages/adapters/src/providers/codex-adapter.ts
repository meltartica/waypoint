import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  TokenUsage,
} from "@waypoint/types";
import { contentToText } from "@waypoint/types";
import { TokenCounter } from "../token-counter.js";
import { fromOpenAIStreamChunk } from "../openai-compat.js";

/**
 * OpenAI Codex — **not** a GitHub product.
 *
 * Its OAuth token is a ChatGPT credential, so inference goes to the ChatGPT
 * backend, which speaks the **Responses** API and only over SSE:
 *
 *   POST https://chatgpt.com/backend-api/codex/responses
 *   Authorization: Bearer <ChatGPT access token>
 *   originator: codex_cli_rs        ← the backend gates on the client identity
 *   store: false                    ← `true` is rejected outright
 *
 * It is *not* `api.githubcopilot.com`: that endpoint belongs to GitHub Copilot,
 * authenticates with a Copilot token minted from a GitHub token, and speaks
 * Chat Completions. Pointing this provider there fails on both the credential
 * and the route.
 */

/** The ChatGPT backend URL. Env-overridable for a proxy or a staging host. */
const CODEX_BASE_URL =
  process.env.CODEX_BASE_URL ?? "https://chatgpt.com/backend-api/codex";

/**
 * Client version the backend expects, as **both** a `Version` header and a
 * `client_version` query parameter.
 *
 * The query parameter is not optional: the Codex backend validates it and
 * rejects a request without it —
 *
 *   {"error":{"message":"[{'type': 'missing', 'loc': ('query', 'client_version'),
 *    'msg': 'Field required'}]","type":"invalid_request_error"}}
 *
 * Exported so the model-discovery path in the API sends the same value instead
 * of keeping a second copy that can drift.
 */
export const CODEX_CLIENT_VERSION = process.env.CODEX_CLIENT_VERSION ?? "0.149.0";

/**
 * Identity headers. The chatgpt.com backend rejects a request that does not look
 * like it came from a Codex client, so these are part of the contract rather
 * than cosmetic.
 */
function codexHeaders(): Record<string, string> {
  return {
    originator: "codex_cli_rs",
    Version: CODEX_CLIENT_VERSION,
    "User-Agent": `codex-cli/${CODEX_CLIENT_VERSION} (Windows 10.0.26200; x64)`,
    "OpenAI-Beta": "responses=experimental",
    Accept: "text/event-stream",
  };
}

/**
 * Appends `client_version`. Kept separate from the path because every ChatGPT
 * backend call needs it, and forgetting it yields an opaque 400 that reads like
 * an auth problem.
 */
export function withClientVersion(url: string): string {
  const u = new URL(url);
  u.searchParams.set("client_version", CODEX_CLIENT_VERSION);
  return u.toString();
}

/**
 * Codex's token carries the ChatGPT account id, which must be sent back as
 * `chatgpt-account-id`. It is a JWT claim, so it is read from the credential
 * rather than stored separately.
 */
function chatGptAccountId(accessToken: string): string | undefined {
  const payload = accessToken.split(".")[1];
  if (!payload) return undefined;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = json["https://api.openai.com/auth"];
    if (auth && typeof auth === "object") {
      const id = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === "string" && id) return id;
    }
    return typeof json.chatgpt_account_id === "string" ? json.chatgpt_account_id : undefined;
  } catch {
    // A non-JWT (or opaque) token simply has no account id to send.
    return undefined;
  }
}

/** System/developer turns become `instructions`; the rest become `input`. */
function splitInstructions(request: ChatRequest): {
  instructions: string | undefined;
  input: { role: string; content: string }[];
} {
  const instructions: string[] = [];
  const input: { role: string; content: string }[] = [];
  for (const message of request.messages) {
    // Codex speaks text: the Responses `input` shape used here takes strings and
    // this adapter has no image path, so a multimodal body is flattened to its
    // text. The gateway gates images on capability, so nothing is silently lost.
    if (message.role === "system") instructions.push(contentToText(message.content));
    else input.push({ role: message.role, content: contentToText(message.content) });
  }
  return { instructions: instructions.join("\n\n") || undefined, input };
}

interface CodexUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
}

interface CodexStreamEvent {
  type?: string;
  delta?: string;
  response?: {
    id?: string;
    model?: string;
    usage?: CodexUsage;
  };
  item?: { type?: string; name?: string; arguments?: string };
}

export class OpenAICodexAdapter implements ProviderAdapter {
  name = "codex" as const;
  private counter = new TokenCounter();

  /**
   * One round-trip against the Responses endpoint, returned as raw SSE text so
   * `chat()` and `stream()` share exactly one request path.
   *
   * Two credential kinds reach the same API surface, and they differ in more
   * than the base URL:
   *
   *   ChatGPT session (token from `~/.codex/auth.json`)
   *     → the ChatGPT backend, which wants the Codex client identity and the
   *       `chatgpt-account-id` claim back.
   *   OpenAI API key (`codex login --with-api-key`)
   *     → the platform API, which bills at standard rates and must **not** be
   *       sent the ChatGPT identity headers.
   */
  private async callResponses(
    request: ChatRequest,
    account: Account,
  ): Promise<Response> {
    const apiKey = account.apiKey;
    const sessionToken = account.accessToken;
    const token = sessionToken ?? apiKey;
    if (!token) throw new Error("No ChatGPT token or OpenAI API key on this Codex account.");

    const { instructions, input } = splitInstructions(request);
    // An API key has no ChatGPT account claim, and it is what distinguishes the
    // two routes when both happen to be present.
    const usingApiKey = !sessionToken && !!apiKey;
    const accountId = usingApiKey ? undefined : (account.orgId ?? chatGptAccountId(token));
    const base = usingApiKey
      ? (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")
      : CODEX_BASE_URL;

    // `client_version` rides as a query parameter on every ChatGPT backend call;
    // the platform API takes none. Sending it only where it belongs keeps the
    // request shaped like the client it is impersonating.
    const responsesUrl = `${base.replace(/\/+$/, "")}/responses`;
    const url = usingApiKey ? responsesUrl : withClientVersion(responsesUrl);

    return fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        // The ChatGPT backend gates on the Codex client identity; the platform
        // API neither needs nor expects it.
        ...(usingApiKey ? { Accept: "text/event-stream" } : codexHeaders()),
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
      },
      body: JSON.stringify({
        model: request.model,
        input,
        ...(instructions ? { instructions } : {}),
        // The ChatGPT backend rejects persistence outright, so this is never
        // optional. The platform API accepts either value.
        store: false,
        stream: true,
        // Codex requires a reasoning summary on reasoning models and also
        // accepts the encrypted payload back; both are harmless when unused.
        include: ["reasoning.encrypted_content"],
        // `max_output_tokens` is **not** accepted by the ChatGPT backend — it
        // answers `400 Unsupported parameter: max_output_tokens`, failing the
        // whole request. The platform Responses API does accept it. Codex's own
        // CLI never sends a token cap, which is why this went unnoticed: any
        // client that set `max_tokens` got a hard 400. Dropping the cap on the
        // session path is the only workable option — the request succeeds and
        // the backend applies its own limit.
        ...(request.maxTokens && usingApiKey ? { max_output_tokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      }),
    });
  }

  /** Turns an SSE body into the events we care about. */
  private async *events(res: Response): AsyncGenerator<CodexStreamEvent> {
    const reader = res.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const payload = line.slice(6).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          yield JSON.parse(payload) as CodexStreamEvent;
        } catch {
          // A partial frame is not fatal; the next read completes it.
        }
      }
    }
  }

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const start = Date.now();
    const res = await this.callResponses(request, account);
    if (!res.ok) throw await this.errorFrom(res);

    let content = "";
    let responseId = request.model;
    let model = request.model;
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    for await (const event of this.events(res)) {
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        content += event.delta;
      } else if (event.type === "response.completed" && event.response) {
        responseId = event.response.id ?? responseId;
        model = event.response.model ?? model;
        usage = this.toUsage(event.response.usage);
      }
    }

    return {
      id: responseId,
      provider: "codex",
      model,
      content,
      finishReason: "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const res = await this.callResponses(request, account);
    if (!res.ok) throw await this.errorFrom(res);

    let responseId = request.model;
    let model = request.model;
    for await (const event of this.events(res)) {
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        yield {
          id: responseId,
          events: [{ type: "text", delta: event.delta }],
        };
      } else if (event.type === "response.completed" && event.response) {
        responseId = event.response.id ?? responseId;
        model = event.response.model ?? model;
        const usage = this.toUsage(event.response.usage);
        yield { id: responseId, events: [{ type: "usage", usage }] };
        // `done` carries the identity the protocol routes need to emit their own
        // terminal frame; omitting it leaves them without a model or id.
        yield {
          id: responseId,
          events: [{ type: "done", finishReason: "stop", model, id: responseId, usage }],
        };
      }
    }
  }

  private toUsage(usage: CodexUsage | undefined): TokenUsage {
    return {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? 0,
      cacheReadTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    };
  }

  /**
   * Surfaces the backend's own error text: a 401 here means "re-authorize", a
   * 403 usually means the plan has no Codex access, and neither is obvious from
   * a bare status code.
   */
  private async errorFrom(res: Response): Promise<Error> {
    const body = await res.text().catch(() => "");
    let detail = body.slice(0, 300);
    try {
      const parsed = JSON.parse(body) as { detail?: string; error?: { message?: string } };
      detail = parsed.detail ?? parsed.error?.message ?? detail;
    } catch {
      // Non-JSON error body; the raw slice is the best available detail.
    }
    if (res.status === 401) {
      return new Error(`Codex rejected the token (401) — re-authorize. ${detail}`);
    }
    if (res.status === 403) {
      return new Error(
        `Codex refused the request (403) — this ChatGPT plan may not include Codex. ${detail}`,
      );
    }
    return new Error(`Codex request failed (${res.status}). ${detail}`);
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!(account.accessToken || account.apiKey);
  }
}

