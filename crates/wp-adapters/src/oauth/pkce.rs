//! PKCE, and the Codex authorization-code flow.
//!
//! Ported from `OAuthManager.getAuthorizationUrl` / `exchangeCode` /
//! `refreshToken` (the Codex half). Ported to `sha2` + `base64` rather than
//! `jsonwebtoken`, because the only crypto here is a SHA-256 digest and the
//! workspace forbids anything whose build script invokes a C compiler.
//!
//! ## Why PKCE even though this is a public client
//!
//! There is no client secret to leak, so PKCE is not protecting a secret — it binds
//! the code to the process that started the flow. The redirect URI is the one the
//! client registered (`http://localhost:1455/auth/callback`), and it cannot be
//! substituted: the login only completes at that exact address, which is why the
//! API process serves that port itself.
//!
//! ## `S256`, never `plain`
//!
//! `plain` sends the verifier itself in the authorization request, which defeats the
//! point. [code_challenge] is therefore the SHA-256 digest, base64url without
//! padding.

use base64::Engine;
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use wp_types::ProviderName;

use crate::adapter::AdapterError;
use crate::http::json as http_json;
use crate::http::{BoxFuture, HttpRequest, Transport};

use super::OAuthTokens;

/// The Codex CLI's public OAuth client id (authorization code + PKCE).
pub const CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";

/// Where the operator is sent to authorize.
pub const OPENAI_AUTHORIZE_URL: &str = "https://auth.openai.com/oauth/authorize";

/// Where the code is exchanged and refreshed.
pub const OPENAI_TOKEN_URL: &str = "https://auth.openai.com/oauth/token";

/// The scope Codex needs: `offline_access` is what makes a refresh token appear.
pub const CODEX_SCOPE: &str = "openid profile email offline_access";

/// A fresh PKCE verifier.
///
/// 48 random bytes, base64url without padding: 64 characters, inside the 43-128 the
/// RFC allows, and full entropy from `rand` rather than a timestamp.
pub fn new_verifier() -> String {
    let mut bytes = [0u8; 48];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The `S256` challenge for a verifier.
pub fn code_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// Build the authorization URL.
///
/// `id_token_add_organizations` is asked for because the account id rides in the
/// id_token's claims and has to be sent back on every inference call.
pub fn authorization_url(client_id: &str, redirect_uri: &str, challenge: &str, state: &str) -> String {
    let mut url = String::with_capacity(220);
    url.push_str(OPENAI_AUTHORIZE_URL);
    url.push('?');
    for (name, value) in [
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", CODEX_SCOPE),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
        ("id_token_add_organizations", "true"),
    ] {
        url.push_str(name);
        url.push('=');
        url.push_str(&encode(value));
        url.push('&');
    }
    url.pop();
    url
}

/// One round-trip against the token endpoint.
struct TokenExchange {
    form: Value,
}

impl TokenExchange {
    fn exchange(code: &str, redirect_uri: &str, verifier: &str) -> Self {
        Self {
            form: json!({
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri,
                "client_id": CODEX_CLIENT_ID,
                "code_verifier": verifier,
            }),
        }
    }

    fn refresh(refresh_token: &str) -> Self {
        Self {
            form: json!({
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": CODEX_CLIENT_ID,
            }),
        }
    }
}

/// The authorization-code flow, over a [`Transport`].
#[derive(Clone)]
pub struct Pkce {
    http: Arc<dyn Transport>,
    client_id: String,
}

impl Pkce {
    /// Build it.
    pub fn new(http: Arc<dyn Transport>) -> Self {
        Self {
            http,
            client_id: CODEX_CLIENT_ID.to_owned(),
        }
    }

    /// The authorization URL for this client.
    pub fn authorization_url(
        &self,
        redirect_uri: &str,
        challenge: &str,
        state: &str,
    ) -> Result<String, AdapterError> {
        Ok(authorization_url(
            &self.client_id,
            redirect_uri,
            challenge,
            state,
        ))
    }

    /// Exchange an authorization code for tokens.
    pub fn exchange<'a>(
        &'a self,
        code: &'a str,
        redirect_uri: &'a str,
        code_verifier: &'a str,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        self.post(TokenExchange::exchange(code, redirect_uri, code_verifier))
    }

    /// A refresh-token grant. A public PKCE client sends no secret.
    pub fn refresh<'a>(
        &'a self,
        refresh_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async move {
            let token = refresh_token.ok_or_else(|| {
                AdapterError::missing(
                    ProviderName::Codex,
                    "no refresh token stored on this Codex account",
                )
            })?;
            let tokens = self.post(TokenExchange::refresh(token)).await?;
            Ok(OAuthTokens {
                // OpenAI rotates refresh tokens; keep the old one when it does not.
                refresh_token: tokens.refresh_token.or_else(|| Some(token.to_owned())),
                ..tokens
            })
        })
    }

    fn post<'a>(
        &'a self,
        exchange: TokenExchange,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async move {
            let request = HttpRequest::json(OPENAI_TOKEN_URL, &exchange.form);
            let body = http_json::send_json(&*self.http, ProviderName::Codex, request).await?;
            let access_token = body
                .get("access_token")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AdapterError::decode(ProviderName::Codex, "the token response had no token")
                })?;
            Ok(OAuthTokens {
                access_token: access_token.to_owned(),
                refresh_token: body
                    .get("refresh_token")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                expires_in: body.get("expires_in").and_then(Value::as_u64).unwrap_or(3600),
                id_token: body.get("id_token").and_then(Value::as_str).map(str::to_owned),
                ..OAuthTokens::default()
            })
        })
    }
}

/// Percent-encode a query value.
fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

