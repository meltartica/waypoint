// ─── Permissions & roles ───────────────────────────────────────────
export type { PermissionDef, PermissionGroup, PermissionGroupId, RoleTemplate } from "./permissions.js";
export {
  PERMISSIONS,
  ALL_PERMISSION_KEYS,
  ROLE_TEMPLATES,
  SYSTEM_ROLE_IDS,
  LEGACY_ROLE_LABELS,
  WILDCARD,
  hasPermission,
  hasAnyPermission,
  canUseConsole,
} from "./permissions.js";

// ─── Provider Identifiers ───────────────────────────────────────────
export type ProviderName =
  | "openai"
  | "anthropic"
  | "google"
  | "mistral"
  | "groq"
  | "deepseek"
  | "deepseek_web"
  | "github_copilot"
  | "codex"
  | "xiaomi_mimo"
  | "opencode_zen"
  | "opencode_go"
  | "zhipuai_coding_plan";

/**
 * `custom` used to sit in this union and had **no adapter**: nothing constructed
 * it, nothing registered it, and `ProviderRouter` skips an unregistered provider
 * with `if (!adapter) continue`. So an account created with it failed the way an
 * exhausted fallback chain fails, which reads as "every provider is down" rather
 * than "this id cannot route". Removed rather than implemented, because a
 * bring-your-own-endpoint provider is what `account.endpoint` already does on
 * every api-key provider; a second name for it only created a way to pick the
 * one id that routes nothing.
 */

// ─── Tools ─────────────────────────────────────────────────────────
/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/** How the model may choose tools. OpenAI takes a string, Anthropic a mode, Gemini a `functionCallingConfig`. */
export type ToolChoice = "auto" | "none" | "required" | { name: string };

/**
 * A tool call requested by the model.
 *
 * `arguments` is the model's JSON **string** as returned by the provider — it is
 * deliberately not parsed here, because models emit invalid JSON often enough
 * that parsing is the caller's decision. Anthropic sends a structured object
 * instead, which its adapter serializes to keep this representation uniform.
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

// ─── Messages ──────────────────────────────────────────────────────
/**
 * A message body, which may carry images alongside text.
 *
 * `string` stays the common case and every existing adapter call site keeps
 * working unchanged — a plain string is still a valid `MessageContent`. The array
 * form exists for multimodal turns, and the gateway only produces it after
 * confirming the target model actually accepts images (`modelCapabilities` in the
 * API), because a text-only model rejects the whole request when handed a part it
 * cannot read.
 */
export type MessageContent = string | ContentPart[];

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: MessageContent;
  name?: string;
  /** Set on `role:"tool"` messages: which call this result answers. */
  toolCallId?: string;
  /** Set on assistant messages that requested tool calls. */
  toolCalls?: ToolCall[];
}

/** True when a message body carries at least one image part. */
export function hasImagePart(content: MessageContent): boolean {
  return Array.isArray(content) && content.some((p) => p.type === "image");
}

/**
 * Flatten a message body to plain text.
 *
 * Used wherever only the words matter: token counting, logging, tool-result
 * plumbing and any adapter that has no image support at all. Joining with a
 * newline keeps separate text parts as separate lines rather than running them
 * together into one sentence the model never wrote.
 */
export function contentToText(content: MessageContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

// ─── Chat Request (normalized, provider-agnostic) ──────────────────
export interface ChatRequest {
  model: string;
  messages: Message[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stream?: boolean;
  stop?: string[];
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  /**
   * Opt this request into the MCP agent loop: the gateway advertises every
   * invocable MCP server's tools, executes the ones the model calls, and feeds
   * the results back for another turn.
   *
   * Off unless asked for. Absent, the request behaves exactly as it always has —
   * a model may still RETURN a tool call, but nothing is executed here.
   */
  mcp?: boolean;
  /** Narrow the MCP tool surface to these server slugs. Implies `mcp: true`. */
  mcpServers?: string[];
  /**
   * Advertise the gateway's `web_search` tool to the model.
   *
   * Independent of `mcp`: search needs no registered server and no `mcp.invoke`
   * permission, so it must not be gated behind an unrelated switch. The model
   * decides whether a question warrants searching.
   */
  webSearch?: boolean;
  /**
   * Reasoning effort for models that expose thinking levels (models.dev's
   * `reasoning_options` effort values, e.g. low / high / max).
   *
   * Passed through to adapters that understand it; a provider that does not is
   * unaffected because the field is only sent when set.
   */
  reasoningEffort?: string;
  /**
   * Advertise the gateway's `python` tool to the model.
   *
   * Runs the model's script in a dedicated sandbox container (stdlib only, no
   * network, rlimits, hard kill at the deadline). Independent of `mcp` exactly
   * like `webSearch`: the containment is the sandbox container itself, so no
   * MCP permission gates it, and a request that never sends this field never
   * gets the tool.
   */
  python?: boolean;
  /** Offer `create_document`: on for the chat shell, off for protocol callers (no card to render). */
  documents?: boolean;
  /**
   * The user this request came from. Not part of any wire protocol — it travels
   * with the request so adapters can key per-caller state (OpenCode's prompt-cache
   * session) now that provider accounts are shared instance-wide rather than
   * owned by a user.
   */
  callerUserId?: string;
  /**
   * The CALLER's connection. Aborts when the client hangs up, so a disconnected
   * coding agent stops costing an upstream generation.
   *
   * Threaded from the route (`c.req.raw.signal`) down to the router, which has to
   * treat an abort as a cancellation rather than as a provider failure: without
   * that distinction, a client hitting Stop made the gateway retry the same
   * attempt with backoff and then fail over to the next account, so the work the
   * caller was cancelling got multiplied.
   *
   * Streaming cancellation needs no per-adapter plumbing: the consumer simply
   * stops iterating, which closes every generator in the chain. The OpenAI SDK
   * aborts its own fetch on `break` (`if (!done) controller.abort()` in its
   * Stream iterator), and closing a `for await` over a `fetch` body cancels the
   * body in the fetch-based adapters.
   */
  signal?: AbortSignal;
}

// ─── Chat Response (normalized) ────────────────────────────────────
export interface ChatResponse {
  id: string;
  provider: ProviderName;
  model: string;
  content: string;
  finishReason: "stop" | "length" | "error" | "content_filter" | "tool_calls";
  usage: TokenUsage;
  latencyMs: number;
  /** Present when the model asked to call tools. */
  toolCalls?: ToolCall[];
}

// ─── Streaming ─────────────────────────────────────────────────────
/**
 * A structured stream event.
 *
 * Providers report streaming very differently, so the adapter layer normalizes
 * onto these four kinds and each protocol route re-renders them into its own
 * wire format (SSE for OpenAI/Anthropic/Gemini, NDJSON for Ollama).
 */
export type StreamEvent =
  | { type: "text"; delta: string }
  /**
   * A reasoning ("thinking") delta from a model that exposes its chain of thought.
   *
   * Kept separate from `text` on purpose. Reasoning is not the answer: it must not
   * be appended to the assistant's content, and every protocol surface has to
   * decide where it goes (OpenAI sends it as `reasoning_content`, Anthropic as a
   * `thinking` block). Folding it into `text` would leak a model's scratchpad into
   * the user-visible reply.
   *
   * Providers that do not expose reasoning simply never emit this.
   */
  | { type: "reasoning"; delta: string }
  /** A streamed tool call. `argumentsDelta` is a **partial JSON fragment**: concatenate by `index`, parse at the end. */
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta?: string }
  /** The result of a tool the GATEWAY executed, as opposed to a `tool_call` the client runs itself. */
  | {
      type: "tool_result";
      id: string;
      name: string;
      ok: boolean;
      content: string;
      /** A file the call produced (`create_document`), rendered as a download card. */
      document?: { title: string; format: string; markdown: string };
    }
  | { type: "usage"; usage: TokenUsage }
  | {
      type: "done";
      finishReason: "stop" | "length" | "error" | "content_filter" | "tool_calls";
      model: string;
      /** The provider that served the turn - set only by `chatStream`'s authoritative `done`; an
       * adapter cannot know it and routing is the router's call. */
      provider?: string;
      id: string;
      usage?: TokenUsage;
    };

export interface StreamChunk {
  id: string;
  events: StreamEvent[];
}

// ─── Token Metrics ─────────────────────────────────────────────────
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt tokens served from the provider's cache, when the provider reports it. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the provider's cache, when the provider reports it. */
  cacheWriteTokens?: number;
}

// ─── Account ───────────────────────────────────────────────────────
/**
 * A configured provider account.
 *
 * The credential fields mirror the Prisma `Account` model. Every adapter reads
 * one or more of these, so they belong on the shared type rather than being
 * cast away at each call site — without them the adapters do not typecheck and
 * the API build (tsc) fails.
 *
 * All are optional: which ones are populated depends on the provider kind
 * (api-key vs OAuth vs web-session).
 */
export interface Account {
  id: string;
  /** Who added the account — **provenance only**: routing never filters on it, and it is
   * null when the original owner was deleted. */
  createdByUserId?: string | null;
  provider: ProviderName;
  active: boolean;
  priority?: number;
  lastUsedAt?: string;
  createdAt: string;

  // API-key providers
  apiKey?: string | null;
  apiKeyHash?: string | null;

  // OAuth providers
  oauthCode?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  tokenExpiresAt?: number | null;

  // Web-session providers (browser auth, e.g. DeepSeek Web)
  sessionCookie?: string | null;
  sessionToken?: string | null;
  /** Accepts a Date or ISO string — consumers pass it to `new Date(...)`. */
  sessionExpiresAt?: Date | string | null;
  /**
   * The upstream workspace/account id, when a provider's API requires it back as a header
   * rather than deriving it from the token (`x-org-id` for OpenCode, `chatgpt-account-id` for Codex).
   */
  orgId?: string | null;

  /**
   * Which client the requests claim to be (`client-profiles.ts`), on the account row; null
   * sends nothing of its own. Metadata in the sense that it is not a credential.
   */
  clientProfile?: string | null;
  nickname?: string | null;
  endpoint?: string | null;
  /**
   * Extra headers for every upstream call to this provider.
   *
   * Applied by the **caller's** `ProviderConfig` overlay, not stored on the
   * account: accounts are instance-wide infrastructure, so a per-user override
   * has to be resolved per request or one user would redirect everyone.
   */
  customHeaders?: Record<string, string> | null;
}

export interface CreateAccountInput {
  provider: ProviderName;
  nickname?: string;
  priority?: number;
  apiKey?: string;
  oauthCode?: string;
  email?: string;
  password?: string;
  endpoint?: string;
}

// ─── Provider Config ───────────────────────────────────────────────
export interface ProviderConfig {
  id: string;
  userId: string;
  provider: ProviderName;
  endpoint?: string;
  customHeaders?: Record<string, string>;
  active: boolean;
  createdAt: string;
}

// ─── User / Auth ───────────────────────────────────────────────────
export interface User {
  id: string;
  email: string;
  role: string;
  createdAt: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface LoginInput {
  email: string;
  password: string;
}

// ─── Request Log ───────────────────────────────────────────────────
export interface RequestLog {
  id: string;
  userId: string;
  provider: ProviderName;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  /** True when no catalog price matched, so `cost` is 0 rather than an estimate. */
  unpriced?: boolean;
  latencyMs: number;
  status: "success" | "failed" | "rate_limited";
  error?: string;
  timestamp: string;
}

// ─── Adapter Interface ─────────────────────────────────────────────
export interface ProviderAdapter {
  name: ProviderName;
  chat(request: ChatRequest, account: Account): Promise<ChatResponse>;
  stream?(request: ChatRequest, account: Account): AsyncIterable<StreamChunk>;
  countTokens(text: string): number;
  validateConfig(account: Account): Promise<boolean>;
}

// ─── Router Types ──────────────────────────────────────────────────
export type RoutingStrategy =
  | "priority"
  | "weighted"
  | "round_robin"
  | "cost_optimized"
  | "latency_optimized";

export interface FallbackChain {
  strategy: RoutingStrategy;
  providers: ProviderName[];
  maxRetries: number;
}

// ─── Error Types ───────────────────────────────────────────────────
export interface WaypointError {
  code: string;
  message: string;
  provider?: ProviderName;
  statusCode?: number;
  retryable: boolean;
}

// ─── API Response Wrappers ─────────────────────────────────────────
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: WaypointError;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
