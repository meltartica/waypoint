//! What a provider declares about itself, once.
//!
//! Ported from `packages/adapters/src/provider-spec.ts`. The catalogue, the
//! pricing map, the quota exemption, the discovery request and the adapter
//! registration are all derived from a [`ProviderSpec`], so none of them is a
//! second place to edit.
//!
//! ## What deliberately stays out
//!
//! Credential *flows*. GitHub's device flow and ChatGPT's PKCE + loopback
//! callback are two different protocols with different endpoints, redirect rules
//! and token shapes; expressing them as data would mean inventing a configuration
//! language with two users. They live in [`crate::oauth`].
//!
//! ## Sentinels
//!
//! DeepSeek's endpoint presets are `api` and `web` — literal strings, not URLs.
//! The dashboard sends whichever the operator picked and the API decides what it
//! means (`web` selects a different provider entirely). [`ProviderSpec::resolves_endpoint`]
//! therefore refuses to hand a non-URL back as a base URL, which is what would
//! otherwise send a request to a host called `api`.

use serde::{Deserialize, Serialize};

/// How an account authenticates.
///
/// `oauth` providers still accept a stored `apiKey` in some cases (Codex talks to
/// the platform API with a key), so this describes the DEFAULT dashboard flow,
/// not an exclusive one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialKind {
    /// A pasted API key.
    ApiKey,
    /// A browser flow that ends in a token.
    Oauth,
}

/// How to fetch this provider's model catalogue.
///
/// The three common shapes are data; the providers whose catalogue needs a second
/// credential or a minted token are [`DiscoveryKind::Custom`] and keep their own
/// code next to their adapter. A descriptor that could express "mint a Copilot
/// token from a GitHub token first" would be a programming language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiscoveryKind {
    /// `GET {endpoint}{path}` with `Authorization: Bearer <key>`.
    Bearer {
        /// Path appended to the endpoint. Absent means `/models`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    /// Anthropic: `x-api-key` plus a pinned `anthropic-version`.
    XApiKey {
        /// Path appended to the endpoint.
        path: String,
        /// The pinned API version.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    /// Gemini: the key travels in the query string, not a header.
    QueryKey {
        /// Path appended to the endpoint.
        path: String,
    },
    /// Needs work the three shapes above cannot describe.
    Custom,
}

impl DiscoveryKind {
    /// The path this discovery request appends to the endpoint, when it has one.
    pub fn path(&self) -> Option<&str> {
        match self {
            DiscoveryKind::Bearer { path } => path.as_deref().or(Some("/models")),
            DiscoveryKind::XApiKey { path, .. } | DiscoveryKind::QueryKey { path } => {
                Some(path.as_str())
            }
            DiscoveryKind::Custom => None,
        }
    }
}

/// Which remaining-allowance meter, if any, this provider publishes.
///
/// `None` means the provider bills against a balance and publishes no "how much is
/// left", so the Quota page must show it as permanently unavailable rather than as
/// a broken meter. This is the old hand-maintained `NO_QUOTA_PROVIDERS` set,
/// inverted: a new provider is exempt by default instead of being forgotten.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    /// GitHub Copilot's premium-request meter.
    GithubCopilot,
    /// Codex's rate-limit windows.
    Codex,
    /// OpenCode Go's remaining allowance.
    OpencodeGo,
}

/// A selectable endpoint in the dashboard.
///
/// `url` is normally a real base URL; DeepSeek uses sentinel strings instead (see
/// the module doc).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderEndpoint {
    /// What the operator sees.
    pub label: String,
    /// What the dashboard sends back.
    pub url: String,
}

impl ProviderEndpoint {
    /// Build one.
    pub fn new(label: &str, url: &str) -> Self {
        Self {
            label: label.to_owned(),
            url: url.to_owned(),
        }
    }
}

/// What a provider's spec CLAIMS to do with a request.
///
/// These are the values `/providers` publishes, taken verbatim from the TS specs.
/// They are declarations, not the adapter's actual behaviour: see
/// [`crate::capabilities::effective`] for the difference, which is real for
/// Anthropic and Google.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    /// Sends `tools` / `tool_choice`.
    pub tools: bool,
    /// Accepts multimodal parts rather than flattening to text.
    pub vision: bool,
    /// Sends `stream_options: {include_usage: true}` and reads usage from the stream.
    pub stream_usage: bool,
}

impl ProviderCapabilities {
    /// Build one.
    pub const fn new(tools: bool, vision: bool, stream_usage: bool) -> Self {
        Self {
            tools,
            vision,
            stream_usage,
        }
    }
}

/// Everything the gateway knows about one provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSpec {
    /// The registration id.
    pub id: wp_types::ProviderName,
    /// Shown in the dashboard.
    pub label: String,
    /// The models.dev provider id this bills as, or `None` when models.dev has no
    /// entry (which makes every request from it `unpriced`).
    ///
    /// Many-to-one is expected: `openai` and `codex` both bill as `openai`.
    pub models_dev_id: Option<String>,
    /// How the default dashboard flow authenticates.
    pub credential: CredentialKind,
    /// Base URL used when the account stores none.
    pub default_endpoint: Option<String>,
    /// Selectable endpoints. The first is the default; empty means free-form only.
    pub endpoints: Vec<ProviderEndpoint>,
    /// Absolute catalogue URL for the dashboard's "where models come from" line.
    ///
    /// Declared rather than derived from `default_endpoint`, because they genuinely
    /// differ: Xiaomi's adapter defaults to `api.xiaomi.com` while its documented
    /// catalogue lives on `api.xiaomimimo.com`. Deriving would silently rewrite one.
    pub models_url: Option<String>,
    /// How to fetch this provider's catalogue.
    pub discovery: DiscoveryKind,
    /// Which remaining-allowance meter it publishes, if any.
    pub quota: Option<QuotaSource>,
    /// What the spec claims (see [`ProviderCapabilities`]).
    pub capabilities: ProviderCapabilities,
}

/// The bits of a spec the dashboard needs.
///
/// Served by `GET /providers`, so the web app can stop keeping its own copies of
/// the label and the endpoint table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogEntry {
    /// The registration id.
    pub name: wp_types::ProviderName,
    /// Shown in the dashboard.
    pub label: String,
    /// How the default flow authenticates.
    pub r#type: CredentialKind,
    /// Where the model list comes from.
    pub models_url: Option<String>,
    /// Selectable endpoints.
    pub endpoints: Vec<ProviderEndpoint>,
    /// The endpoint used when the account stores none.
    pub default_endpoint: Option<String>,
}

/// Project a spec down to what the dashboard reads.
pub fn to_catalog_entry(spec: &ProviderSpec) -> ProviderCatalogEntry {
    ProviderCatalogEntry {
        name: spec.id,
        label: spec.label.clone(),
        r#type: spec.credential,
        models_url: spec.models_url.clone(),
        endpoints: spec.endpoints.clone(),
        default_endpoint: spec.default_endpoint.clone(),
    }
}

/// Re-exported so `spec` stays the one place a catalogue-related name is reached from.
pub use crate::catalogue::{catalogue_ids, is_disabled, parse_catalogue, ListedModel};

/// True when a stored endpoint is really a variant selector rather than a URL.
///
/// DeepSeek's presets are the only users, and the failure mode of forgetting this is a
/// request to a host named `api`.
pub fn is_sentinel(url: &str) -> bool {
    !url.starts_with("http://") && !url.starts_with("https://")
}

impl ProviderSpec {
    /// The base URL a request should use for `account`.
    ///
    /// A sentinel is skipped rather than returned: `api`/`web` select a *provider*,
    /// not a host.
    pub fn resolves_endpoint(&self, account: &wp_types::Account) -> Option<String> {
        if let Some(endpoint) = account.endpoint.as_deref() {
            if !is_sentinel(endpoint) && !endpoint.is_empty() {
                return Some(endpoint.to_owned());
            }
        }
        self.default_endpoint.clone()
    }
}

