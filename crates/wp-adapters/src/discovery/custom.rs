//! The two providers whose catalogue is not a URL over a stored credential.
//!
//! Copilot needs a token minted from the GitHub one; Codex needs `client_version` and, for an
//! API-key account, a different host entirely. Both are here rather than in
//! [`super::request_for`] because neither is a dialect a URL can describe, and keeping them
//! apart is what stops the fourth arm of a `match` growing into the whole module.

use wp_types::{Account, ProviderName};

use super::{missing, own_headers, truncate, DiscoveryDeps, DiscoveryError};
use crate::headers;
use crate::http::{with_query, HttpRequest};
use crate::spec::ProviderSpec;

/// The platform catalogue, for a Codex account that holds an API key rather than a session.
pub(super) const OPENAI_PLATFORM_MODELS: &str = "https://api.openai.com/v1/models";

/// The two providers whose catalogue is not a URL over a stored credential.
pub(super) async fn custom_request(
    deps: &DiscoveryDeps<'_>,
    spec: &ProviderSpec,
    account: &Account,
    catalogue: Option<String>,
) -> Result<HttpRequest, DiscoveryError> {
    let provider = spec.id;
    match provider {
        ProviderName::GithubCopilot => {
            let url = catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?;
            let github = account
                .access_token
                .clone()
                .or_else(|| account.api_key.clone())
                .filter(|token| !token.is_empty())
                .ok_or_else(|| missing(provider, "a GitHub token"))?;
            let minted = copilot_token(deps, account, &github).await?;
            let mut own = vec![headers::copilot_authorization(&minted)];
            own.extend(headers::copilot_identity());
            Ok(HttpRequest::get(url).headers(own_headers(account, own)))
        }
        ProviderName::Codex => {
            let token = account
                .access_token
                .clone()
                .or_else(|| account.api_key.clone())
                .filter(|token| !token.is_empty())
                .ok_or_else(|| missing(provider, "a ChatGPT token"))?;
            let authorization = headers::bearer(&token);
            if account.access_token.is_none() {
                let own = vec![authorization];
                return Ok(HttpRequest::get(OPENAI_PLATFORM_MODELS).headers(own_headers(account, own)));
            }
            let url = catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?;
            let url = with_query(&url, &[("client_version", deps.codex_client_version)]);
            let own = vec![
                authorization,
                ("originator".to_owned(), headers::CODEX_ORIGINATOR.to_owned()),
                ("Version".to_owned(), deps.codex_client_version.to_owned()),
                (
                    "User-Agent".to_owned(),
                    format!("codex-cli/{} (Windows 10.0.26200; x64)", deps.codex_client_version),
                ),
            ];
            Ok(HttpRequest::get(url).headers(own_headers(account, own)))
        }
        _ => {
            let url = catalogue.ok_or(DiscoveryError::NoCatalogue { provider })?;
            let own = headers::credential_headers(provider, account);
            Ok(HttpRequest::get(url).headers(own_headers(account, own)))
        }
    }
}

/// The Copilot inference token, from the cache or freshly minted.
///
/// The cache is not an optimisation here: the exchange is rate-limited, and a dashboard that
/// syncs and probes in the same minute would otherwise mint twice for one account.
async fn copilot_token(
    deps: &DiscoveryDeps<'_>,
    account: &Account,
    github: &str,
) -> Result<String, DiscoveryError> {
    let now = deps.clock.now_unix();
    if let Some(minted) = deps.tokens.minted(ProviderName::GithubCopilot, &account.id, now) {
        return Ok(minted.token);
    }
    let minted = deps.oauth.mint_copilot_token(github).await.map_err(|error| {
        DiscoveryError::Failed {
            provider: ProviderName::GithubCopilot,
            status: None,
            detail: format!("the Copilot token exchange failed: {}", truncate(&error.to_string())),
        }
    })?;
    deps.tokens
        .remember(ProviderName::GithubCopilot, &account.id, minted.clone(), now);
    Ok(minted.token)
}
