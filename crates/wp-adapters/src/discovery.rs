//! Asking a provider for its catalogue, and using that answer as a credential probe.
//!
//! Ported from `fetchModelsFromProvider` in `apps/api/src/routes/providers.ts`. The
//! **response** parser already lived in [`crate::catalogue`]; what was missing was the
//! request, and it belongs here rather than in `wp-api` because the shapes it encodes are
//! provider policy — header spelling, endpoint, and for the two OAuth providers a credential
//! that has to be minted before the request can be built. Putting that in a route is the
//! twelve-edit-sites problem [`ProviderSpec`] exists to end.
//!
//! ## Two providers are not a URL
//!
//! `DiscoveryKind` carries the three dialects a URL can describe (`bearer`, `x-api-key`,
//! `query-key`). `custom` is Copilot and Codex, and neither fits:
//!
//! - Copilot's catalogue needs the **short-lived Copilot token**, minted from the GitHub
//!   token at sign-in. The GitHub token itself is refused, so a request built from the
//!   stored credential earns a 401 that reads like an expired key.
//! - Codex's catalogue needs **`client_version` as a query parameter** (not only a header).
//!   Without it the backend answers `400 missing client_version`, which reads like an auth
//!   failure and hides the cause. An account holding an API key and no session token belongs
//!   to the **platform** API instead, which has its own catalogue and no such requirement.
//!
//! ## What this deliberately does not carry
//!
//! The TS version also lifted a display name, context window, capability flags and aliases
//! out of each row, and wrote `ModelPrice` fallback rows so a model models.dev has not heard
//! of could still be routed. Here a listing yields **ids only** ([`ListedModel`]), so the
//! write-back keeps only what the price snapshot can name. The trade is recorded as a
//! deviation in `docs/rust-port-findings.md`: a provider whose ids lag models.dev loses those
//! models until the snapshot catches up, where TS recovered them as unpriced.

use serde::Serialize;
use wp_types::{Account, ProviderName};

mod custom;

use custom::custom_request;

use crate::catalogue::catalogue_ids;
use crate::headers;
use crate::http::{join_url, with_query, Clock, HttpRequest, Transport};
use crate::oauth::{OAuthClient, TokenStore};
use crate::spec::{DiscoveryKind, ProviderSpec};

/// How much of a provider's error body is quoted back.
///
/// The body explains more than the status line (a 400 here is usually "missing
/// Authorization header", a 401 "token expired"), but it is also untrusted text that ends up
/// in a dashboard, so it is capped rather than embedded whole.
const DETAIL_LIMIT: usize = 200;

/// Everything a discovery request needs from the outside world.
pub struct DiscoveryDeps<'a> {
    /// Where bytes go.
    pub transport: &'a dyn Transport,
    /// The Copilot token exchange.
    pub oauth: &'a dyn OAuthClient,
    /// The minted-token cache, so two syncs a minute apart mint once.
    pub tokens: &'a dyn TokenStore,
    /// Latency and token expiry.
    pub clock: &'a dyn Clock,
    /// The Codex `client_version` this build claims to be.
    pub codex_client_version: &'a str,
}

/// What one provider answered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Discovery {
    /// The routable ids, already filtered of rows the provider says are unusable.
    pub models: Vec<String>,
    /// How long the round trip took, for the route's message.
    pub latency_ms: u64,
}

/// Why a catalogue could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryError {
    /// The account holds no credential this provider accepts.
    NoCredential {
        /// Which provider.
        provider: ProviderName,
        /// What was missing, in the operator's words.
        need: &'static str,
    },
    /// The provider publishes no catalogue reachable with a stored credential.
    NoCatalogue {
        /// Which provider.
        provider: ProviderName,
    },
    /// The request or the answer failed.
    Failed {
        /// Which provider.
        provider: ProviderName,
        /// The status, when the failure was an HTTP one.
        status: Option<u16>,
        /// Provider detail, already truncated.
        detail: String,
    },
}

impl DiscoveryError {
    /// The dashboard code for this failure.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoCredential { .. } => "NO_CREDENTIAL",
            Self::NoCatalogue { .. } => "NO_CATALOGUE",
            Self::Failed { status: Some(401 | 403), .. } => "CREDENTIAL_REFUSED",
            Self::Failed { .. } => "UPSTREAM_ERROR",
        }
    }

    /// A sentence an operator can act on.
    pub fn message(&self) -> String {
        match self {
            Self::NoCredential { provider, need } => {
                format!("{provider} needs {need} on this account.")
            }
            Self::NoCatalogue { provider } => format!(
                "{provider} publishes no model catalogue that a stored credential can read; \
                 add models by hand, or check the provider's own documentation."
            ),
            Self::Failed { provider, status: Some(status), detail } => {
                format!("{provider} /models returned {status}: {detail}")
            }
            Self::Failed { provider, detail, .. } => {
                format!("{provider} /models could not be read: {detail}")
            }
        }
    }
}

/// Ask one provider, over one account's stored credential, for its catalogue.
///
/// A failure here is [`DiscoveryError`] rather than an empty list, because an empty list is
/// the one answer the caller must never act on: writing it back is what made a model list
/// permanently empty (`AGENTS.md` §11 trap 5).
pub async fn fetch_catalogue(
    deps: &DiscoveryDeps<'_>,
    spec: &ProviderSpec,
    account: &Account,
) -> Result<Discovery, DiscoveryError> {
    let started = deps.clock.now_ms();
    let request = request_for(deps, spec, account).await?;
    let response = deps.transport.send(request).await.map_err(|error| {
        DiscoveryError::Failed {
            provider: spec.id,
            status: None,
            detail: truncate(&error.to_string()),
        }
    })?;
    let status = response.status;
    let text = response.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(DiscoveryError::Failed { provider: spec.id, status: Some(status), detail: truncate(&text) });
    }
    let payload: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
        DiscoveryError::Failed {
            provider: spec.id,
            status: Some(status),
            detail: "the answer was not JSON".to_owned(),
        }
    })?;
    Ok(Discovery {
        models: catalogue_ids(&payload),
        latency_ms: deps.clock.now_ms().saturating_sub(started),
    })
}

/// Every provider whose catalogue a stored credential can read.
pub fn is_discoverable(spec: &ProviderSpec) -> bool {
    models_url(spec).is_some()
}

/// The catalogue URL declared by the spec, when it is a real URL.
fn models_url(spec: &ProviderSpec) -> Option<String> {
    spec.models_url.clone().filter(|url| !url.is_empty())
}

/// An account endpoint worth using as a replacement base.
///
/// A preset name (`api`, `web`) is a **sentinel**, not a URL, and joining a path onto one
/// produces a host named `api`.
fn account_base(account: &Account) -> Option<String> {
    account
        .endpoint
        .clone()
        .filter(|endpoint| !endpoint.is_empty() && !crate::spec::is_sentinel(endpoint))
}

pub(super) fn truncate(text: &str) -> String {
    let text = text.trim();
    let mut kept: String = text.chars().take(DETAIL_LIMIT).collect();
    if text.chars().count() > DETAIL_LIMIT {
        kept.push('…');
    }
    kept
}

/// Join an account endpoint and a catalogue path, without doubling a version prefix.
///
/// The TS formula was plain concatenation (`account.endpoint + discovery.path`), and every
/// provider whose default endpoint already ends in `/v1` declared a path that starts with
/// `/v1` — so an Anthropic account with a custom endpoint asked for `/v1/v1/models` and
/// answered 404. The prefix is stripped from the path when the base already carries it,
/// because the base is the half a human typed.
fn join_discovery(base: &str, path: &str) -> String {
    let base = base.trim_end_matches('/');
    let trimmed = path.trim_start_matches('/');
    if let Some(version) = base.rsplit('/').next() {
        if let Some(rest) = trimmed.strip_prefix(&format!("{version}/")) {
            return join_url(base, rest);
        }
    }
    join_url(base, path)
}

pub(super) fn own_headers(account: &Account, own: Vec<(String, String)>) -> Vec<(String, String)> {
    headers::merge(own, account.custom_headers.as_ref())
}

pub(super) fn missing(provider: ProviderName, need: &'static str) -> DiscoveryError {
    DiscoveryError::NoCredential { provider, need }
}

/// Build the one request this provider needs.
async fn request_for(
    deps: &DiscoveryDeps<'_>,
    spec: &ProviderSpec,
    account: &Account,
) -> Result<HttpRequest, DiscoveryError> {
    let provider = spec.id;
    let catalogue = models_url(spec);
    let base = account_base(account);
    match &spec.discovery {
        DiscoveryKind::Bearer { path } => {
            let url = match (&base, path.as_deref()) {
                (Some(endpoint), Some(path)) => join_discovery(endpoint, path),
                (Some(endpoint), None) => join_url(endpoint, "/models"),
                (None, _) => catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?,
            };
            if account.api_key.as_deref().unwrap_or_default().is_empty() {
                return Err(missing(provider, "an API key"));
            }
            let own = headers::credential_headers(provider, account);
            Ok(HttpRequest::get(url).headers(own_headers(account, own)))
        }
        DiscoveryKind::XApiKey { path, version } => {
            let url = match &base {
                Some(endpoint) if !path.is_empty() => join_discovery(endpoint, path),
                Some(endpoint) => join_url(endpoint, "/models"),
                None => catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?,
            };
            if account.api_key.as_deref().unwrap_or_default().is_empty() {
                return Err(missing(provider, "an API key"));
            }
            let mut own = headers::credential_headers(provider, account);
            if let Some(version) = version {
                own.retain(|(name, _)| !name.eq_ignore_ascii_case("anthropic-version"));
                own.push(("anthropic-version".to_owned(), version.clone()));
            }
            Ok(HttpRequest::get(url).headers(own_headers(account, own)))
        }
        DiscoveryKind::QueryKey { path } => {
            let url = match &base {
                Some(endpoint) if !path.is_empty() => join_discovery(endpoint, path),
                Some(endpoint) => join_url(endpoint, "/models"),
                None => catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?,
            };
            let key = account.api_key.clone().filter(|key| !key.is_empty());
            let Some(key) = key else {
                return Err(missing(provider, "an API key"));
            };
            let url = with_query(&url, &[("key", key.as_str())]);
            Ok(HttpRequest::get(url).headers(own_headers(account, Vec::new())))
        }
        DiscoveryKind::Custom => custom_request(deps, spec, account, catalogue).await,
    }
}

#[cfg(test)]
mod tests;
