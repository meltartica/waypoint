import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  TokenUsage,
} from "@waypoint/types";
import { contentToText } from "@waypoint/types";
import { TokenCounter } from "../../token-counter.js";
import { withCustomHeadersInline } from "../../provider-headers.js";
import { fromOpenAIStreamChunk } from "../../openai-compat.js";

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

/**
 * One entry in the Responses `input` array.
 *
 * Not just `{role, content}`: a tool conversation needs `function_call` items (the
 * model's request) and `function_call_output` items (the result), which are
 * STRUCTURED entries rather than messages. Sending a `role: "tool"` message instead
 * is rejected outright — the Responses API's roles are user/assistant/system/
 * developer — so a multi-turn tool loop would fail on its second round.
 */
type CodexInputItem =
  | { role: string; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

/** System/developer turns become `instructions`; the rest become `input`. */
export function splitInstructions(request: ChatRequest): {
  instructions: string | undefined;
  input: CodexInputItem[];
} {
  const instructions: string[] = [];
  const input: CodexInputItem[] = [];
  for (const message of request.messages) {
    // Codex speaks text: the Responses `input` shape used here takes strings and
    // this adapter has no image path, so a multimodal body is flattened to its
    // text. The gateway gates images on capability, so nothing is silently lost.
    if (message.role === "system") {
      instructions.push(contentToText(message.content));
      continue;
    }
    /*
     * A `tool` turn is the RESULT of a call, and the Responses API wants it as a
     * `function_call_output` keyed by the call id. Without this translation the
     * name and the correlation are both lost, and the model cannot tell which of
     * two parallel calls the output answers.
     */
    if (message.role === "tool") {
      if (!message.toolCallId) continue;
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: contentToText(message.content),
      });
      continue;
    }
    /*
     * An assistant turn that requested tools must be replayed as the `function_call`
     * items themselves, BEFORE its visible text. The backend matches each
     * `function_call_output` to a preceding `function_call` with the same call id, so
     * dropping these breaks the pairing that the output above relies on.
     */
    for (const call of message.toolCalls ?? []) {
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      });
    }
    const text = contentToText(message.content);
    if (text !== "") input.push({ role: message.role, content: text });
  }
  return { instructions: instructions.join("\n\n") || undefined, input };
}

/**
 * Tool definitions in the Responses shape.
 *
 * The difference from Chat Completions is structural and silent if got wrong: here
 * the function's fields sit at the TOP level (`{type:"function", name, parameters}`)
 * where Chat Completions nests them under `function`. Sending the nested shape is
 * accepted by the API as a tool with no name, so the model is offered a tool it
 * cannot call and the failure looks like the model choosing not to.
 */
export function toCodexTools(request: ChatRequest): unknown[] | undefined {
  if (!request.tools?.length) return undefined;
  return request.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    // A schema is required by the API; an absent one becomes an empty object rather
    // than the string "undefined".
    parameters: tool.parameters ?? { type: "object", properties: {} },
  }));
}

/** `tool_choice`, in the three spellings the Responses API accepts. */
function toCodexToolChoice(choice: ChatRequest["toolChoice"]): unknown {
  if (choice === undefined) return undefined;
  if (choice === "required") return "required";
  if (choice === "none") return "none";
  if (choice === "auto") return "auto";
  return { type: "function", name: choice.name };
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
  /** Present on `response.output_item.added` / `.done`. */
  output_index?: number;
  item_id?: string;
  response?: {
    id?: string;
    model?: string;
    usage?: CodexUsage;
    output?: { type?: string; name?: string; arguments?: string; call_id?: string; id?: string }[];
  };
  item?: {
    type?: string;
    name?: string;
    arguments?: string;
    call_id?: string;
    id?: string;
  };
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
    const tools = toCodexTools(request);
    const toolChoice = toCodexToolChoice(request.toolChoice);
    // An API key has no ChatGPT account claim, and it is what distinguishes the
    // two routes when both happen to be present.
    const usingApiKey = !sessionToken && !!apiKey;
    const accountId = usingApiKey ? undefined : (account.orgId ?? chatGptAccountId(token));
    /*
     * The credential kind picks the DEFAULT base, and `account.endpoint` overrides it.
     *
     * The endpoint is a transport override, not a dialect one: a mirror or a
     * self-hosted Responses-compatible base is reachable this way, while the identity
     * headers and `client_version` still follow the credential kind, because those
     * describe who is calling rather than where. Before this, a `ProviderConfig`
     * endpoint for `codex` was silently ignored - the same "editable, read by nothing"
     * shape as the decorative switches.
     */
    const base =
      account.endpoint ??
      (usingApiKey ? (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1") : CODEX_BASE_URL);

    // `client_version` rides as a query parameter on every ChatGPT backend call;
    // the platform API takes none. Sending it only where it belongs keeps the
    // request shaped like the client it is impersonating.
    const responsesUrl = `${base.replace(/\/+$/, "")}/responses`;
    const url = usingApiKey ? responsesUrl : withClientVersion(responsesUrl);

    return fetch(url, {
      method: "POST",
      /*
       * The caller's abort signal, on both the streaming and the buffered path.
       * Without it a disconnected client left this request running to completion:
       * a full Codex generation billed for nobody.
       */
      signal: request.signal,
      headers: withCustomHeadersInline(
        {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          // The ChatGPT backend gates on the Codex client identity; the platform
          // API neither needs nor expects it.
          ...(usingApiKey ? { Accept: "text/event-stream" } : codexHeaders()),
          ...(accountId ? { "chatgpt-account-id": accountId } : {}),
        },
        account,
      ),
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
        /*
         * The summary has to be **asked for**. `include` alone is not enough: the
         * backend only emits `response.reasoning_summary_text.delta` frames when
         * the request carries a `reasoning.summary` value, so without this the
         * three Codex models — all of them reasoning models — stream their
         * thinking to nobody, and the caller watches a silent pause instead.
         *
         * Scoped to the ChatGPT session path on purpose. Every model that path
         * can reach is a reasoning model, so the parameter is always valid there.
         * The platform API also *rejects* `reasoning` outright on a
         * non-reasoning model (a plain `gpt-4o` answers 400 rather than ignoring
         * it), and an API-key account may name any model at all, so it is left
         * untouched rather than risk turning a working call into a hard failure.
         */
        ...(usingApiKey
          ? {}
          : {
              reasoning: {
                summary: "auto",
                ...(request.reasoningEffort ? { effort: request.reasoningEffort } : {}),
              },
            }),
        // `max_output_tokens` is **not** accepted by the ChatGPT backend — it
        // answers `400 Unsupported parameter: max_output_tokens`, failing the
        // whole request. The platform Responses API does accept it. Codex's own
        // CLI never sends a token cap, which is why this went unnoticed: any
        // client that set `max_tokens` got a hard 400. Dropping the cap on the
        // session path is the only workable option — the request succeeds and
        // the backend applies its own limit.
        ...(request.maxTokens && usingApiKey ? { max_output_tokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        // Tool calling (T2-4). Absent when the caller sent no tools, so a plain chat
        // request is byte-identical to before.
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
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
    /*
     * Tool calls arrive as `response.output_item.added` frames of type
     * `function_call`, with the arguments accumulated separately. A buffered caller
     * that ignores them gets `content: ""` and no `toolCalls` — i.e. an empty answer
     * with no explanation, because the model did exactly what it was asked and the
     * adapter dropped the result.
     *
     * `finishReason` must then be `tool_calls`: the gateway's MCP loop and every
     * client branch on it to decide whether to execute anything at all.
     */
    const calls = new Map<number, { id: string; name: string; args: string }>();

    for await (const event of this.events(res)) {
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        content += event.delta;
      } else if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
        const index = event.output_index ?? 0;
        calls.set(index, {
          id: event.item.call_id ?? event.item.id ?? `call_${index}`,
          name: event.item.name ?? "",
          args: event.item.arguments ?? "",
        });
      } else if (event.type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
        const entry = calls.get(event.output_index ?? 0);
        if (entry) entry.args += event.delta;
      } else if (event.type === "response.completed" && event.response) {
        responseId = event.response.id ?? responseId;
        model = event.response.model ?? model;
        usage = this.toUsage(event.response.usage);
        /*
         * A fallback for backends that omit the incremental frames: the completed
         * response carries the whole `output` array, and a call present there but not
         * seen streaming is added rather than lost.
         */
        for (const [index, item] of (event.response.output ?? []).entries()) {
          if (item.type !== "function_call" || calls.has(index)) continue;
          calls.set(index, {
            id: item.call_id ?? item.id ?? `call_${index}`,
            name: item.name ?? "",
            args: item.arguments ?? "",
          });
        }
      }
    }

    const toolCalls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({ id: call.id, name: call.name, arguments: call.args }));

    return {
      id: responseId,
      provider: "codex",
      model,
      content,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const res = await this.callResponses(request, account);
    if (!res.ok) throw await this.errorFrom(res);

    let responseId = request.model;
    let model = request.model;
    /*
     * Tool calls on the streaming path.
     *
     * The backend announces a call with `response.output_item.added` (carrying the
     * name and call id) and then its arguments as
     * `response.function_call_arguments.delta` frames. Both are required: a consumer
     * that forwards only the deltas gets JSON fragments with no name to attach them
     * to, and one that forwards only the announcement gets an empty argument string.
     *
     * The event's `output_index` is used as the `tool_call` index so several
     * parallel calls stay distinct - the accumulator in `chatStream` keys on it.
     */
    for await (const event of this.events(res)) {
      if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
        yield {
          id: responseId,
          events: [
            {
              type: "tool_call",
              index: event.output_index ?? 0,
              id: event.item.call_id ?? event.item.id ?? `call_${event.output_index ?? 0}`,
              name: event.item.name ?? "",
              // The backend normally sends the arguments only as deltas, but when it
              // inlines them here they must not be dropped.
              ...(event.item.arguments ? { argumentsDelta: event.item.arguments } : {}),
            },
          ],
        };
      } else if (event.type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
        yield {
          id: responseId,
          events: [
            {
              type: "tool_call",
              index: event.output_index ?? 0,
              argumentsDelta: event.delta,
            },
          ],
        };
      } else if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        yield {
          id: responseId,
          events: [{ type: "text", delta: event.delta }],
        };
      } else if (
        /*
         * Reasoning arrives on two event names: `reasoning_summary_text` for the
         * summary the request asks for, and `reasoning_text` when the backend
         * sends raw chain-of-thought. Both are the model's scratchpad, so both
         * map to `reasoning` — never to `text`, which is the answer the caller
         * sees and the string the token fallback counts.
         */
        (event.type === "response.reasoning_summary_text.delta" ||
          event.type === "response.reasoning_text.delta") &&
        typeof event.delta === "string" &&
        // The backend opens a summary part with an empty delta; forwarding it
        // would emit a zero-length `thinking_delta` frame on every stream.
        event.delta.length > 0
      ) {
        yield {
          id: responseId,
          events: [{ type: "reasoning", delta: event.delta }],
        };
      } else if (event.type === "response.completed" && event.response) {
        responseId = event.response.id ?? responseId;
        model = event.response.model ?? model;
        const usage = this.toUsage(event.response.usage);
        yield { id: responseId, events: [{ type: "usage", usage }] };
        /*
         * `done` carries the identity the protocol routes need to emit their own
         * terminal frame; omitting it leaves them without a model or id.
         *
         * The finish reason reports `tool_calls` when the completed response contains
         * function calls, so the MCP loop and the client protocols know to run
         * something rather than treating the (often empty) text as the whole answer.
         */
        const calledTools = (event.response.output ?? []).some((item) => item.type === "function_call");
        yield {
          id: responseId,
          events: [{ type: "done", finishReason: calledTools ? "tool_calls" : "stop", model, id: responseId, usage }],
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

