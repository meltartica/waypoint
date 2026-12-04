//! The OAuth flows, and the seam that keeps them out of every test.
//!
//! Ported from `packages/adapters/src/oauth-manager.ts`. Two providers need a
//! browser flow and they need *different* ones:
//!
//! - **`github_copilot` → GitHub's device flow.** A browser redirect needs a
//!   registered callback URL, which a self-hosted gateway does not have; the device
//!   flow does not, and it is what the Copilot CLI itself uses. The GitHub token it
//!   returns is then exchanged for a short-lived Copilot token, which is the
//!   credential inference actually uses.
//! - **`codex` → OpenAI authorization code + PKCE** against `auth.openai.com`. There
//!   is no device flow for that client, so it needs a redirect and a local callback
//!   (port 1455, served by the API process, because the login only completes at the
//!   registered address — probing what an endpoint accepts is not the same as knowing
//!   what the flow requires).
//!
//! ## Why this is a trait
//!
//! Every test in this crate runs offline. [`OAuthClient`] is the only place a
//! credential is exchanged, so a test substitutes a fake and a router or adapter
//! test never needs a token. [`HttpOAuthClient`] is the production implementation,
//! and it goes through [`crate::http::Transport`] like everything else, so even the
//! flows themselves are testable without a network.
//!
//! ## Deliberate omission
//!
//! `basicAuth()` from the TS manager. It built a `Basic` header for a confidential
//! client and was referenced by nothing (`void basicAuth;` at the bottom of the
//! file). Both flows here are **public** clients, which is why the code verifier
//! exists at all.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use wp_types::ProviderName;

use crate::adapter::AdapterError;
use crate::http::{BoxFuture, Transport};

pub mod github_device;
pub mod github_token;
pub mod pkce;
pub mod store;

pub use github_device::{decide_poll, GithubDeviceFlow, COPILOT_CLIENT_ID};
pub use github_token::{GithubTokens, COPILOT_TOKEN_URL, GITHUB_ACCESS_TOKEN_URL, GITHUB_USER_URL};
pub use pkce::{code_challenge, new_verifier, Pkce, CODEX_CLIENT_ID};
pub use store::{MemoryTokenStore, MintedToken, NoTokenStore, TokenStore};

/// The code an operator types into the browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCodeGrant {
    /// Polled with this.
    pub device_code: String,
    /// Shown to the person.
    pub user_code: String,
    /// Where they type it.
    pub verification_uri: String,
    /// Seconds until the code dies.
    pub expires_in: u64,
    /// Minimum seconds between polls; polling faster earns `slow_down`.
    pub interval: u64,
}

/// What a completed flow produced.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthTokens {
    /// The credential to store.
    pub access_token: String,
    /// Present only when the app opts into refresh tokens.
    pub refresh_token: Option<String>,
    /// Seconds the access token lives.
    pub expires_in: u64,
    /// Provider-reported identity, when the flow can read it.
    pub email: Option<String>,
    /// The OIDC id_token, when the provider sends one.
    ///
    /// Codex carries the ChatGPT account id in its claims, and that id has to be
    /// sent back as `chatgpt-account-id` on every inference call.
    pub id_token: Option<String>,
    /// Copilot only: the minted inference token.
    pub copilot_token: Option<String>,
    /// Copilot only: when the minted token expires, Unix seconds.
    pub copilot_token_expires_at: Option<i64>,
}

/// One poll's outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollResult {
    /// The operator has not finished in the browser yet.
    Pending {
        /// A new interval, when GitHub asked for a longer one.
        interval: Option<u64>,
    },
    /// The flow finished.
    Complete(OAuthTokens),
    /// The flow cannot continue.
    Failed(String),
}

impl PollResult {
    /// True for the healthy in-progress states.
    pub fn is_pending(&self) -> bool {
        matches!(self, PollResult::Pending { .. })
    }
}

/// The credential exchanges this crate needs.
pub trait OAuthClient: Send + Sync {
    /// Begin a device flow.
    fn start_device_flow<'a>(
        &'a self,
        provider: ProviderName,
        scopes: &'a [String],
    ) -> BoxFuture<'a, Result<DeviceCodeGrant, AdapterError>>;

    /// Poll once. `Pending` is a healthy answer, not an error.
    fn poll_device_flow<'a>(
        &'a self,
        device_code: &'a str,
    ) -> BoxFuture<'a, Result<PollResult, AdapterError>>;

    /// Exchange a GitHub token for the short-lived Copilot inference token.
    fn mint_copilot_token<'a>(
        &'a self,
        github_token: &'a str,
    ) -> BoxFuture<'a, Result<MintedToken, AdapterError>>;

    /// The authorization-code URL with PKCE.
    fn authorization_url(
        &self,
        redirect_uri: &str,
        code_challenge: &str,
        state: &str,
    ) -> Result<String, AdapterError>;

    /// Exchange an authorization code (with its PKCE verifier) for tokens.
    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        redirect_uri: &'a str,
        code_verifier: &'a str,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>>;

    /// Refresh an expired credential.
    ///
    /// Copilot re-mints from the long-lived GitHub token, which is the path that
    /// works without an opt-in refresh token; Codex uses a normal refresh grant.
    fn refresh<'a>(
        &'a self,
        provider: ProviderName,
        refresh_token: Option<&'a str>,
        github_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>>;
}

/// The production client: device flow plus PKCE, over [`Transport`].
pub struct HttpOAuthClient {
    device: GithubDeviceFlow,
    pkce: Pkce,
}

impl HttpOAuthClient {
    /// Build it over one transport, so both flows share a connection pool.
    pub fn new(http: Arc<dyn Transport>) -> Self {
        Self {
            device: GithubDeviceFlow::new(http.clone()),
            pkce: Pkce::new(http),
        }
    }
}

impl OAuthClient for HttpOAuthClient {
    fn start_device_flow<'a>(
        &'a self,
        provider: ProviderName,
        scopes: &'a [String],
    ) -> BoxFuture<'a, Result<DeviceCodeGrant, AdapterError>> {
        self.device.start(provider, scopes)
    }

    fn poll_device_flow<'a>(
        &'a self,
        device_code: &'a str,
    ) -> BoxFuture<'a, Result<PollResult, AdapterError>> {
        self.device.poll(device_code)
    }

    fn mint_copilot_token<'a>(
        &'a self,
        github_token: &'a str,
    ) -> BoxFuture<'a, Result<MintedToken, AdapterError>> {
        self.device.tokens().mint(github_token)
    }

    fn authorization_url(
        &self,
        redirect_uri: &str,
        code_challenge: &str,
        state: &str,
    ) -> Result<String, AdapterError> {
        self.pkce
            .authorization_url(redirect_uri, code_challenge, state)
    }

    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        redirect_uri: &'a str,
        code_verifier: &'a str,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        self.pkce.exchange(code, redirect_uri, code_verifier)
    }

    fn refresh<'a>(
        &'a self,
        provider: ProviderName,
        refresh_token: Option<&'a str>,
        github_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        if provider == ProviderName::GithubCopilot {
            return self.device.tokens().refresh(refresh_token, github_token);
        }
        self.pkce.refresh(refresh_token)
    }
}
