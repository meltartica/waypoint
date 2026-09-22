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
  | "github_codex"
  | "xiaomi_mimo"
  | "opencode_zen"
  | "opencode_go"
  | "custom";

// ─── Tools ─────────────────────────────────────────────────────────
/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/**
 * How the model may choose tools. Each protocol renders this differently:
 * OpenAI takes `"auto"|"none"|"required"|{type:"function",...}`, Anthropic takes
 * `{type:"auto"|"any"|"tool"|"none"}`, Gemini takes a `functionCallingConfig` mode.
 */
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
export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  /** Set on `role:"tool"` messages: which call this result answers. */
  toolCallId?: string;
  /** Set on assistant messages that requested tool calls. */
  toolCalls?: ToolCall[];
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
   * A tool call being streamed. `argumentsDelta` is a **partial JSON fragment** —
   * providers split tool arguments across chunks, so consumers must concatenate
   * by `index` and parse only once the stream finishes.
   */
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: TokenUsage }
  | {
      type: "done";
      finishReason: "stop" | "length" | "error" | "content_filter" | "tool_calls";
      model: string;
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
export interface Account {
  id: string;
  userId: string;
  provider: ProviderName;
  active: boolean;
  priority?: number;
  lastUsedAt?: string;
  createdAt: string;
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
