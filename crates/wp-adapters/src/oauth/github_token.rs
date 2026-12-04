//! GitHub's token endpoints: the Copilot exchange, the identity read, and refresh.
//!
//! Split from [`crate::oauth::github_device`] because the two concerns differ: the device
//! flow is a *polling protocol*, while everything here is a *token exchange* that the
//! adapter needs on its own — [`crate::providers::github_copilot`] mints per request and
//! `validate_config` mints too, without ever starting a device flow.
//!
//! ## The rule this file exists for
//!
//! **The GitHub token is not the inference credential.** `api.githubcopilot.com` accepts a
//! short-lived Copilot token from `copilot_internal/v2/token`, which expires within the
//! hour. A404 from the exchange means "this account has no Copilot subscription" far more
//! often than "wrong URL", so the status is kept in the error rather than replaced by a
//! generic message.
//!
//! The exchange endpoint gates on the **editor identity**, not only the token: a bare
//! `Authorization` header is rejected, which is why [`crate::headers::copilot_token_headers`]
//! exists and is used here rather than reconstructed.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::ProviderName;

use crate::adapter::AdapterError;
use crate::headers;
use crate::http::{json as http_json, BoxFuture, HttpRequest, Method, Transport};

use super::store::MintedToken;
use super::OAuthTokens;

/// Where the device code is exchanged (used by refresh grants too).
pub const GITHUB_ACCESS_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
/// Where the account's label comes from.
pub const GITHUB_USER_URL: &str = "https://api.github.com/user";
/// Where a GitHub token becomes an inference token.
pub const COPILOT_TOKEN_URL: &str = "https://api.github.com/copilot_internal/v2/token";

/// The GitHub token exchanges.
#[derive(Clone)]
pub struct GithubTokens {
    http: Arc<dyn Transport>,
    client_id: String,
}

impl GithubTokens {
    /// Build it for a public OAuth client id.
    pub fn new(http: Arc<dyn Transport>, client_id: impl Into<String>) -> Self {
        Self {
            http,
            client_id: client_id.into(),
        }
    }

    /// Exchange a GitHub token for the short-lived Copilot inference token.
    pub fn mint<'a>(
        &'a self,
        github_token: &'a str,
    ) -> BoxFuture<'a, Result<MintedToken, AdapterError>> {
        Box::pin(async move {
            let request = HttpRequest {
                method: Method::Get,
                url: COPILOT_TOKEN_URL.to_owned(),
                headers: headers::copilot_token_headers(&format!("token {github_token}")),
                body: None,
                cancel: None,
            };
            let response = self
                .http
                .send(request)
                .await
                .map_err(|error| http_json::transport_error(ProviderName::GithubCopilot, error))?;
            if !response.is_ok() {
                let status = response.status;
                let detail = response.text().await.unwrap_or_default();
                return Err(AdapterError::Upstream {
                    provider: ProviderName::GithubCopilot,
                    status,
                    body: format!(
                        "Copilot token exchange failed; this usually means the GitHub account \
                         has no Copilot subscription. {}",
                        detail.chars().take(120).collect::<String>()
                    ),
                });
            }
            let text = response
                .text()
                .await
                .map_err(|error| http_json::transport_error(ProviderName::GithubCopilot, error))?;
            let body = http_json::parse_json(ProviderName::GithubCopilot, &text)?;
            let token = body
                .get("token")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AdapterError::decode(
                        ProviderName::GithubCopilot,
                        "Copilot token exchange returned no token",
                    )
                })?;
            Ok(MintedToken {
                token: token.to_owned(),
                expires_at: body.get("expires_at").and_then(Value::as_i64),
            })
        })
    }

    /// The account's label, when GitHub will say. Never a reason to fail a flow.
    pub async fn identity(&self, github_token: &str) -> Option<String> {
        let request = HttpRequest::get(GITHUB_USER_URL)
            .header("Authorization", format!("token {github_token}"))
            .header("Accept", "application/json")
            .header("User-Agent", "Waypoint/1.0");
        let response = self.http.send(request).await.ok()?;
        if !response.is_ok() {
            return None;
        }
        let body = http_json::parse_json(ProviderName::GithubCopilot, &response.text().await.ok()?).ok()?;
        body.get("email")
            .and_then(Value::as_str)
            .or_else(|| body.get("login").and_then(Value::as_str))
            .map(str::to_owned)
    }

    /// Refresh: re-mint from the GitHub token, or exchange a refresh token first.
    ///
    /// Re-minting is preferred because a GitHub OAuth app only issues refresh tokens when it
    /// opts in, so that is the path that actually works.
    pub fn refresh<'a>(
        &'a self,
        refresh_token: Option<&'a str>,
        github_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async move {
            let github = match (github_token, refresh_token) {
                (Some(token), _) => token.to_owned(),
                (None, Some(token)) => self.refresh_github(token).await?,
                (None, None) => {
                    return Err(AdapterError::missing(
                        ProviderName::GithubCopilot,
                        "no GitHub token or refresh token stored on this account",
                    ))
                }
            };
            let minted = self.mint(&github).await?;
            Ok(OAuthTokens {
                access_token: github,
                expires_in: u64::try_from(minted.remaining_secs(now_unix())).unwrap_or(0),
                copilot_token: Some(minted.token),
                copilot_token_expires_at: minted.expires_at,
                ..OAuthTokens::default()
            })
        })
    }

    /// A GitHub refresh grant; only reachable for apps that issue refresh tokens.
    async fn refresh_github(&self, refresh_token: &str) -> Result<String, AdapterError> {
        let request = HttpRequest::json(
            GITHUB_ACCESS_TOKEN_URL,
            &json!({
                "client_id": self.client_id,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            }),
        )
        .header("Accept", "application/json")
        .header("User-Agent", "Waypoint/1.0");
        let body = http_json::send_json(&*self.http, ProviderName::GithubCopilot, request).await?;
        body.get("access_token")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| {
                AdapterError::decode(
                    ProviderName::GithubCopilot,
                    "GitHub token refresh returned no token",
                )
            })
    }
}

fn now_unix() -> i64 {
    chrono::Utc::now().timestamp()
}
