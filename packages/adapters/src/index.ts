export { OpenAICompatibleAdapter } from "./openai-compatible.js";
export type { OpenAICompatibleOptions } from "./openai-compatible.js";

export { PROVIDER_SPECS, PROVIDER_SPECS_BY_ID, providerSpec } from "./providers/index.js";
export type {
  CredentialKind,
  DiscoveryKind,
  ProviderCapabilities,
  ProviderCatalogEntry,
  ProviderEndpoint,
  ProviderSpec,
  QuotaSource,
} from "./provider-spec.js";
export { catalogueIncludesModelsDevIds, toCatalogEntry } from "./provider-spec.js";

// The four adapters that keep their own implementation. Everything OpenAI-shaped
// is built by `OpenAICompatibleAdapter` from a spec instead.
export { AnthropicAdapter } from "./providers/anthropic/adapter.js";
export { GeminiAdapter } from "./providers/google/adapter.js";
export { DeepSeekWebAdapter } from "./providers/deepseek-web/adapter.js";
export { GitHubCopilotAdapter } from "./providers/github-copilot/adapter.js";
export {
  OpenAICodexAdapter,
  CODEX_CLIENT_VERSION,
  withClientVersion,
} from "./providers/codex/adapter.js";

export {
  OPENCODE_AFFINITY_HEADER,
  OPENCODE_CLIENT,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_ORG_HEADER,
  OPENCODE_PROJECT,
  OPENCODE_PROJECT_HEADER,
  OPENCODE_PUBLIC_KEY,
  OPENCODE_SESSION_HEADER,
  OPENCODE_SESSION_ID_HEADER,
  OPENCODE_USER_AGENT,
  isFreeOpenCodeModel,
  isFreeOpenCodeRequest,
  opencodeSessionId,
  opencodeHeaders,
} from "./opencode-session.js";
export {
  opencodeFreeExtraTools,
  opencodeFreePromptSignature,
} from "./opencode-free-signature.js";

export { ProviderRouter, upstreamStatus, isAbortError, abortError } from "./router.js";
export { withCustomHeaders, withCustomHeadersInline } from "./provider-headers.js";
export { genericAdapter } from "./generic-adapter.js";
export {
  CLIENT_PROFILES,
  DEFAULT_CLIENT_PROFILE,
  isKnownClientProfile,
  resolveClientProfile,
  type ClientProfile,
} from "./client-profiles.js";
export type { RouteObserver } from "./router.js";
export { TokenCounter } from "./token-counter.js";
export { OAuthManager, oauthManager, oauthClientIds } from "./oauth-manager.js";
export type { DeviceCodeGrant, OAuthTokens, PollResult } from "./oauth-manager.js";
export { WebSessionManager } from "./web-session-manager.js";
