import type { ProviderAdapter, ProviderName } from "@waypoint/types";

/**
 * Everything the rest of the codebase needs to know about a provider, declared
 * once and next to its adapter.
 *
 * ## Why this exists
 *
 * Adding a provider used to mean editing twelve places across three packages:
 * the `ProviderName` union, a new adapter file, the adapters barrel, the
 * `registerAdapter` list, the `/providers` catalogue, the model-discovery
 * switch, `PROVIDER_MAP`, `NO_QUOTA_PROVIDERS`, and three separate
 * `defaultEndpoints` tables in the web app. Every one of those is derived from
 * something a provider already knows about itself, so the duplication was
 * purely accidental.
 *
 * A spec is the single source: the catalogue, the pricing map, the discovery
 * request, the quota exemption and the adapter itself are all built from it.
 * Adding a provider is now one file plus one line in `providers/index.ts`.
 *
 * ## What deliberately stays out
 *
 * Credential *flows* (GitHub device code, ChatGPT PKCE with a loopback
 * callback) are not modelled here. They are two different protocols with
 * different endpoints, redirect rules and token shapes, and expressing them as
 * data would mean inventing a configuration language with two users. They live
 * in `apps/api/src/routes/oauth.ts` and `services/codex-loopback.ts`.
 */

/**
 * How an account authenticates.
 *
 * `oauth` providers still accept a stored `apiKey` in some cases (Codex talks to
 * the platform API with a key), so this describes the DEFAULT dashboard flow,
 * not an exclusive one.
 */
export type CredentialKind = "api_key" | "oauth";

/**
 * How to fetch this provider's model catalogue.
 *
 * The three common shapes are data; the two providers whose catalogue needs a
 * second credential or a minted token are `custom` and keep their own code in
 * `routes/providers.ts`. That is a deliberate line: a descriptor that can
 * express "mint a Copilot token from a GitHub token first" would be a
 * programming language.
 */
export type DiscoveryKind =
  /**
   * `GET {endpoint}{path}` with `Authorization: Bearer <apiKey>`.
   * OpenAI, Groq, DeepSeek, Mistral, Xiaomi, OpenCode.
   */
  | { kind: "bearer"; path?: string }
  /** Anthropic: `x-api-key` plus a pinned `anthropic-version`. */
  | { kind: "x-api-key"; path: string; version?: string }
  /** Gemini: the key travels in the query string, not a header. */
  | { kind: "query-key"; path: string }
  /**
   * The catalogue needs work the three shapes above cannot describe: Copilot
   * mints a short-lived token first, Codex reads a different envelope and needs
   * `client_version`. Handled by `fetchModelsFromProvider`'s own switch.
   */
  | { kind: "custom" };

/**
 * Which remaining-allowance meter, if any, this provider publishes.
 *
 * `null` means the provider bills against a balance and publishes no "how much
 * is left", so the Quota page must show it as permanently unavailable rather
 * than as a broken meter. This is what used to be the hand-maintained
 * `NO_QUOTA_PROVIDERS` set, inverted: a new provider is exempt by default
 * instead of being forgotten and showing a permanent error card.
 */
export type QuotaSource = "github_copilot" | "codex" | "opencode_go" | null;

/**
 * A selectable endpoint in the dashboard.
 *
 * `url` is normally a real base URL. Two providers use sentinel strings instead
 * because their "endpoint" choice is really a variant: DeepSeek's `api` vs
 * `web` picks a different adapter entirely. The dashboard sends whatever is
 * here and the API decides what it means, so a sentinel is not a special case
 * in the UI.
 */
export interface ProviderEndpoint {
  label: string;
  url: string;
}

/**
 * What an adapter can actually do with a request.
 *
 * These are declarations, not capabilities the router enforces at runtime: a
 * provider that cannot take `tools` will ignore the field, and the gateway
 * already gates images on the model's own capabilities. They exist so the
 * factory knows which wire features to send and so a future routing rule can
 * skip a provider that cannot serve a request shape.
 */
export interface ProviderCapabilities {
  /** Sends `tools` / `tool_choice`. */
  tools: boolean;
  /** Accepts multimodal content parts rather than flattening to text. */
  vision: boolean;
  /** Sends `stream_options: {include_usage: true}` and reads usage from the stream. */
  streamUsage: boolean;
}

/**
 * Providers whose own `/models` lists only their first-party brand while the API
 * also fronts other vendors named only by models.dev (Mistral serves DeepSeek/
 * GLM/Zai ids its catalogue omits). Account-scoped providers (Codex, OpenCode
 * Zen/Go) return their full entitlement list, so models.dev must not add ids
 * there.
 */
export function catalogueIncludesModelsDevIds(provider: string): boolean {
  return provider === "mistral";
}

export interface ProviderSpec {
  id: ProviderName;
  /** Shown in the dashboard. */
  label: string;
  /**
   * The models.dev provider id this bills as, or `null` when models.dev has no
   * entry (a model with no price is deliberately unroutable, see `pricing.ts`).
   *
   * Many-to-one is expected: `openai` and `codex` both bill as `openai`, which
   * is why the reverse index is a `Map<string, string[]>` and not an object.
   */
  modelsDevId: string | null;
  credential: CredentialKind;
  /** Base URL used when the account has none stored. */
  defaultEndpoint: string | null;
  /** Selectable endpoints. The first is the default; empty means free-form only. */
  endpoints: ProviderEndpoint[];
  /**
   * Absolute catalogue URL for the dashboard's "where models come from" line,
   * or `null` when the provider has no readable catalogue.
   *
   * Declared rather than derived from `defaultEndpoint`, because they genuinely
   * differ: Xiaomi's adapter defaults to `api.xiaomi.com` while its documented
   * catalogue lives on `api.xiaomimimo.com`. Deriving would silently rewrite
   * one of them.
   */
  modelsUrl: string | null;
  discovery: DiscoveryKind;
  quota: QuotaSource;
  capabilities: ProviderCapabilities;
  /** Build the adapter. Called once at boot. */
  create: () => ProviderAdapter;
}

/**
 * The bits of a spec the dashboard needs.
 *
 * Served by `GET /providers`, so the web app can stop keeping its own copies of
 * the label, the logo key and the endpoint table. The web cannot import this
 * package (it pulls in the OpenAI SDK and axios), which is why this travels
 * over HTTP instead.
 */
export interface ProviderCatalogEntry {
  name: ProviderName;
  label: string;
  type: CredentialKind;
  modelsUrl: string | null;
  endpoints: ProviderEndpoint[];
  defaultEndpoint: string | null;
}

export function toCatalogEntry(spec: ProviderSpec): ProviderCatalogEntry {
  return {
    name: spec.id,
    label: spec.label,
    type: spec.credential,
    modelsUrl: spec.modelsUrl,
    endpoints: spec.endpoints,
    defaultEndpoint: spec.defaultEndpoint,
  };
}
