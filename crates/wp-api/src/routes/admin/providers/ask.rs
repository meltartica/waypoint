//! Asking for a provider's catalogue, and what to do when there is nothing to ask.
//!
//! Split from [`super::discovery`] because that module owns the two dashboard buttons and
//! their envelopes, while this one owns the *request*: which account's credential, which
//! header dialect, and which of two sources answers when the provider publishes no list.
//!
//! ## Three providers publish no catalogue a credential can read
//!
//! `opencode_zen`, `opencode_go` and `deepseek_web` declare `DiscoveryKind::Custom` with
//! `models_url: None`: there is no URL to ask, so the sync answered `NO_CATALOGUE` and told
//! the operator to type model ids by hand. The list exists anyway — **models.dev carries it,
//! keyed by the same billing id the price snapshot already uses** — so the sync takes it from
//! there instead of asking a human to retype a catalogue.
//!
//! The fallback is not a new source of truth. `wp_admin::catalog::filter_sync_models` keeps
//! only ids the price snapshot can name, and that snapshot *is* the models.dev payload, so an
//! id models.dev does not list could never survive a sync regardless. Reading the list from
//! models.dev removes the dead end, not the filter.
//!
//! ## Only `NO_CATALOGUE` falls back
//!
//! A 401 stays a 401. Answering a list fetched from a third party after a refused credential
//! would turn a broken account into a green sync, and the operator would only find out when
//! the first request failed.

use wp_adapters::discovery::{
    fetch_catalogue, Discovery, DiscoveryDeps, DiscoveryError,
};
use wp_adapters::{ProviderName, ProviderSpec};
use wp_admin::pricing::billing_provider;
use wp_types::Account;

use crate::error::ApiError;
use crate::state::AppState;

/// Where a sync's candidate list came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Origin {
    /// The provider's own `/models`, over a stored credential.
    Provider,
    /// models.dev, because there is no endpoint a credential can read.
    ModelsDev,
}

impl Origin {
    /// The word the envelope and the log carry.
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Provider => "provider",
            Self::ModelsDev => "models.dev",
        }
    }
}

/// One request, the provider's own catalogue, with the failure left raw.
///
/// Raw rather than mapped because the caller has to tell `NO_CATALOGUE` (fall back) from
/// every other failure (report it), and an [`ApiError`] has already lost that distinction.
pub(super) async fn provider_catalogue(
    state: &AppState,
    spec: &ProviderSpec,
    account: &Account,
) -> Result<Discovery, DiscoveryError> {
    let providers = &state.providers;
    let deps = DiscoveryDeps {
        transport: providers.transport.as_ref(),
        oauth: providers.oauth.as_ref(),
        tokens: providers.tokens.as_ref(),
        clock: providers.clock.as_ref(),
        codex_client_version: providers.registry.env().endpoints.codex_client_version.as_str(),
    };
    fetch_catalogue(&deps, spec, account).await
}

/// The candidate list a sync may write, and where it came from.
///
/// The provider is asked first: its own listing is the only source that reflects what this
/// credential can serve. `NO_CATALOGUE` is the single failure worth answering anyway, because
/// it means "there is no URL", not "the answer was bad".
pub(super) async fn candidate(
    state: &AppState,
    spec: &ProviderSpec,
    account: &Account,
) -> Result<(Discovery, Origin), ApiError> {
    match provider_catalogue(state, spec, account).await {
        Ok(found) => Ok((found, Origin::Provider)),
        Err(DiscoveryError::NoCatalogue { provider }) => {
            let started = state.now_ms();
            let models = models_dev_catalogue(state, provider).await?;
            let latency_ms = state.now_ms().saturating_sub(started).max(0) as u64;
            Ok((Discovery { models, latency_ms }, Origin::ModelsDev))
        }
        Err(other) => Err(explain(other)),
    }
}

/// The ids models.dev lists for one provider, as a checkable answer rather than an empty one.
///
/// An empty result is an error for the same reason a provider's empty listing is: the sync
/// writes what it receives, and `filter_sync_models` already refuses to overwrite a working
/// list with nothing. Reporting "0 models" as a success would tell the operator the catalogue
/// is empty when the truth is that models.dev has no entry for this provider.
pub(super) async fn models_dev_catalogue(
    state: &AppState,
    provider: ProviderName,
) -> Result<Vec<String>, ApiError> {
    let payload = state.admin.catalog.fetch().await.map_err(|err| {
        ApiError::new(
            502,
            "CATALOGUE_UNREADABLE",
            format!("models.dev could not be read: {err}"),
        )
    })?;
    let ids = wp_admin::pricing::catalogue_ids(&payload, provider);
    if ids.is_empty() {
        return Err(ApiError::bad_request("NO_CATALOGUE", no_entry(provider)));
    }
    Ok(ids)
}

/// A discovery failure as the status a client must branch on.
///
/// `502` for an upstream refusal, because the gateway did nothing wrong and a `4xx` would
/// tell the operator to fix their own request; `400` for the two cases that are the
/// instance's configuration (`NO_CATALOGUE`, `NO_CREDENTIAL`).
pub(super) fn explain(err: DiscoveryError) -> ApiError {
    match err {
        // A provider that refused, timed out or answered nonsense is not the operator's
        // mistake, so it is a gateway failure even when the provider's own status was a
        // 4xx — including the transport case, where there is no status at all. Telling
        // someone to fix their request because someone else's server hung is a dead end.
        DiscoveryError::Failed { .. } => ApiError::new(502, err.code(), err.message()),
        DiscoveryError::NoCredential { .. } | DiscoveryError::NoCatalogue { .. } => {
            ApiError::bad_request(err.code(), err.message())
        }
    }
}

/// Why there was no list to take, naming the one id that decides it.
fn no_entry(provider: ProviderName) -> String {
    match billing_provider(provider) {
        Some(billing) => format!(
            "{provider} publishes no catalogue a stored credential can read, and models.dev \
             lists no models under \"{billing}\"."
        ),
        None => format!(
            "{provider} publishes no catalogue a stored credential can read and has no \
             models.dev entry to take one from."
        ),
    }
}

#[cfg(test)]
mod tests;
