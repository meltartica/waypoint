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

// ─── Messages ──────────────────────────────────────────────────────
export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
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
}

// ─── Chat Response (normalized) ────────────────────────────────────
export interface ChatResponse {
  id: string;
  provider: ProviderName;
  model: string;
  content: string;
  finishReason: "stop" | "length" | "error" | "content_filter";
  usage: TokenUsage;
  latencyMs: number;
}

// ─── Streaming ─────────────────────────────────────────────────────
export interface StreamChunk {
  id: string;
  delta: string;
  finishReason?: string;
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
