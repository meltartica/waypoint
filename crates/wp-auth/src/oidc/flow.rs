//! The authorization-code flow: start, and the callback's state machine.
//!
//! Ported from `startOidcFlow` / `completeOidcFlow` in
//! `apps/api/src/services/oidc.ts`.
//!
//! ## The state row is the CSRF token, not decoration
//!
//! The row is written **before** the browser leaves, so a callback that arrives without
//! a matching row is refused rather than trusted. It is deleted on use either way — a
//! replayed callback must not get a second attempt, and a state that survives a failed
//! exchange is a value an attacker can keep guessing against. That is why
//! [`OidcStateStore`] has `take` rather than `find`: the delete cannot be forgotten by a
//! caller.
//!
//! The PKCE verifier and the nonce live in that row and never leave the server. The
//! verifier would stop being proof of possession in the browser; the nonce would stop
//! stopping a replay.
//!
//! ## Why the captcha runs before the outbound discovery fetch
//!
//! `AGENTS.md` §7 is explicit that `/oidc/start` is a **POST** with a JSON body (a GET
//! would put the captcha token in history, `Referer` and the access log) and that the
//! captcha gate runs **before** the outbound fetch. [`Flow::start`] takes an
//! already-resolved decision for that reason: a captcha-refused request must not cause
//! this module to make an outbound call, so the caller gates first and only then gets a
//! flow. The reverse order would let an unauthenticated request drive traffic to the
//! identity provider.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore;

use super::discovery::Metadata;
use super::identity::Identity;
use super::verify::{token_kid, verify_id_token, Expected};
use super::{Discovery, OidcConfig, OidcError};
use super::pkce;
use crate::redirect::sanitise_redirect;
use crate::BoxFuture;

/// How long a started sign-in stays completable.
pub const STATE_TTL_MS: i64 = 10 * 60_000;

/// How many random bytes the state and the nonce hold.
pub const STATE_BYTES: usize = 24;

/// The row a started flow writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewState {
    /// The CSRF token the provider echoes back.
    pub state: String,
    /// The PKCE verifier. Never sent to the browser.
    pub code_verifier: String,
    /// The nonce the id_token must carry.
    pub nonce: String,
    /// Where to send the browser afterwards, already validated to be a local path.
    pub redirect_to: Option<String>,
    /// When the row stops being acceptable, Unix milliseconds.
    pub expires_at_ms: i64,
}

/// The row a callback reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateSnapshot {
    /// The PKCE verifier stored with the flow.
    pub code_verifier: String,
    /// The nonce stored with the flow.
    pub nonce: String,
    /// The validated destination.
    pub redirect_to: Option<String>,
    /// Expiry, Unix milliseconds.
    pub expires_at_ms: i64,
}

/// The state rows, implemented by the wiring crate over `wp_db`.
pub trait OidcStateStore: Send + Sync {
    /// Read a state row **and delete it**, in that order, whatever the rest does.
    fn take<'a>(&'a self, state: &'a str) -> BoxFuture<'a, Option<StateSnapshot>>;

    /// Write a state row for a flow that is about to leave the browser.
    fn save<'a>(&'a self, row: &'a NewState) -> BoxFuture<'a, ()>;
}

/// A flow that has been written down and can be sent to the provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartedFlow {
    /// The authorization URL to redirect to.
    pub url: String,
    /// The state token, also the CSRF value the callback must repeat.
    pub state: String,
    /// The row that was written.
    pub row: NewState,
}

/// What a completed callback establishes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedFlow {
    /// Who signed in. Whether they may have an account is a separate question.
    pub identity: Identity,
    /// The validated destination.
    pub redirect_to: Option<String>,
}

/// One instance's flow.
pub struct Flow<'a> {
    /// Discovery, with its caches.
    pub discovery: &'a Discovery,
    /// The state rows.
    pub store: &'a dyn OidcStateStore,
    /// The SSO configuration.
    pub config: &'a OidcConfig,
}

impl Flow<'_> {
    /// Begin a login: write the state row, then build the authorization URL.
    pub async fn start(
        &self,
        redirect_to: Option<&str>,
        now_ms: i64,
    ) -> Result<StartedFlow, OidcError> {
        let metadata = self.discovery.metadata(self.config, now_ms).await?;
        let row = NewState {
            state: random_token(),
            code_verifier: pkce::new_verifier(),
            nonce: random_token(),
            // Only a local path is kept: an absolute URL here would turn the gateway
            // into an open redirector right after a successful login.
            redirect_to: sanitise_redirect(redirect_to),
            expires_at_ms: now_ms + STATE_TTL_MS,
        };
        self.store.save(&row).await;
        Ok(StartedFlow {
            url: authorization_url(&metadata, self.config, &row),
            state: row.state.clone(),
            row,
        })
    }

    /// Finish a login: consume the state row, exchange the code, verify the id_token.
    pub async fn complete(
        &self,
        code: &str,
        state: &str,
        now_ms: i64,
    ) -> Result<CompletedFlow, OidcError> {
        // Consumed first and unconditionally: a replayed callback must not be able to
        // try again, whatever happens below.
        let row = self.store.take(state).await.ok_or(OidcError::InvalidState)?;
        if row.expires_at_ms <= now_ms {
            return Err(OidcError::ExpiredState);
        }
        let metadata = self.discovery.metadata(self.config, now_ms).await?;
        let id_token = self.exchange(&metadata, code, &row.code_verifier).await?;

        let kid = token_kid(&id_token);
        let keys = self
            .discovery
            .keys(self.config, kid.as_deref(), now_ms)
            .await?;
        let claims = verify_id_token(
            &id_token,
            &keys,
            &Expected {
                issuer: &self.config.issuer,
                client_id: &self.config.client_id,
                nonce: &row.nonce,
                algorithms: &metadata.signing_algorithms,
                now_ms,
            },
        )?;
        Ok(CompletedFlow {
            identity: Identity::from_claims(&self.config.role_claim, &claims),
            redirect_to: row.redirect_to,
        })
    }

    /// Exchange the code for tokens and return the id_token.
    async fn exchange(
        &self,
        metadata: &Metadata,
        code: &str,
        code_verifier: &str,
    ) -> Result<String, OidcError> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &self.config.redirect_uri),
            ("client_id", &self.config.client_id),
            ("code_verifier", code_verifier),
        ]
        .iter()
        .map(|(name, value)| format!("{name}={}", encode_component(value)))
        .collect::<Vec<_>>()
        .join("&");
        let basic = self
            .config
            .client_secret
            .as_ref()
            .map(|secret| (self.config.client_id.as_str(), secret.as_str()));
        let transport = self.discovery.transport();
        let tokens = transport
            .post_form(&metadata.token_endpoint, &form, basic)
            .await?;
        tokens
            .get("id_token")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            // No id_token means the provider ignored the `openid` scope. Reading the
            // access token as if it were an identity would be a different token with
            // different guarantees.
            .ok_or(OidcError::NoIdToken)
    }
}

/// A fresh random token, base64url without padding.
#[must_use]
pub fn random_token() -> String {
    let mut bytes = [0u8; STATE_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The authorization URL for a started flow.
#[must_use]
pub fn authorization_url(metadata: &Metadata, config: &OidcConfig, row: &NewState) -> String {
    let challenge = pkce::code_challenge(&row.code_verifier);
    let params = [
        ("response_type", "code"),
        ("client_id", config.client_id.as_str()),
        ("redirect_uri", config.redirect_uri.as_str()),
        ("scope", config.scopes.as_str()),
        ("state", row.state.as_str()),
        ("nonce", row.nonce.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", pkce::CHALLENGE_METHOD),
    ];
    let query: Vec<String> = params
        .iter()
        .map(|(name, value)| format!("{name}={}", encode_component(value)))
        .collect();
    format!("{}?{}", metadata.authorization_endpoint, query.join("&"))
}

/// Percent-encode one URL or form value.
pub(crate) fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte))
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests;
