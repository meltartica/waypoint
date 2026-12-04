//! GitHub's device flow.
//!
//! Ported from `OAuthManager.startDeviceFlow` / `pollDeviceFlow`. A browser redirect needs
//! a registered callback URL, which a self-hosted gateway does not have; the device flow
//! does not, and it is what the Copilot CLI itself uses.
//!
//! ## The trap this file exists to hold
//!
//! **GitHub answers the poll with HTTP 200 and an `error` field.** A pending authorization
//! is not an HTTP error, so [`decide_poll`] reads the body before the status: treating
//! `authorization_pending` as a transport failure aborts a flow that is working perfectly.
//! `slow_down` is equally healthy and carries a longer interval GitHub wants honoured.
//!
//! The token exchanges themselves live in [`crate::oauth::github_token`], because the
//! adapter needs to mint without ever starting a flow.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::ProviderName;

use crate::adapter::AdapterError;
use crate::http::{json as http_json, BoxFuture, HttpRequest, Transport};

use super::github_token::{GithubTokens, GITHUB_ACCESS_TOKEN_URL};
use super::{DeviceCodeGrant, PollResult};

/// The Copilot CLI's public OAuth app id (device flow).
///
/// Public in the same sense a native app's client id is: it ships inside the official CLI.
/// Embedded so the flow works without configuration.
pub const COPILOT_CLIENT_ID: &str = "Iv1.b507a08c87ecfe98";

/// Where the device code is requested.
pub const GITHUB_DEVICE_CODE_URL: &str = "https://github.com/login/device/code";

/// Read a poll response, **body first**.
///
/// The status is checked by the caller only after this, because the pending states arrive as
/// a 200 with an `error` field.
pub fn decide_poll(body: &Value) -> PollResult {
    match body.get("error").and_then(Value::as_str) {
        Some("authorization_pending") => return PollResult::Pending { interval: None },
        Some("slow_down") => {
            // Honour the longer gap GitHub sent back; polling at the old rate earns another
            // `slow_down` and never completes.
            return PollResult::Pending {
                interval: body.get("interval").and_then(Value::as_u64).or(Some(10)),
            };
        }
        Some("expired_token") => {
            return PollResult::Failed("the device code expired, start again".to_owned())
        }
        Some("access_denied") => {
            return PollResult::Failed("authorization was denied in the browser".to_owned())
        }
        Some(other) => {
            let description = body
                .get("error_description")
                .and_then(Value::as_str)
                .unwrap_or(other);
            return PollResult::Failed(description.to_owned());
        }
        None => {}
    }
    let Some(access_token) = body.get("access_token").and_then(Value::as_str) else {
        return PollResult::Failed("GitHub returned no access token".to_owned());
    };
    PollResult::Complete(super::OAuthTokens {
        access_token: access_token.to_owned(),
        refresh_token: body
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::to_owned),
        expires_in: body.get("expires_in").and_then(Value::as_u64).unwrap_or(0),
        ..super::OAuthTokens::default()
    })
}

/// The device flow, over a [`Transport`].
#[derive(Clone)]
pub struct GithubDeviceFlow {
    http: Arc<dyn Transport>,
    client_id: String,
    tokens: GithubTokens,
}

impl GithubDeviceFlow {
    /// Build it for a public OAuth client id.
    pub fn new(http: Arc<dyn Transport>) -> Self {
        Self {
            tokens: GithubTokens::new(http.clone(), COPILOT_CLIENT_ID),
            http,
            client_id: COPILOT_CLIENT_ID.to_owned(),
        }
    }

    /// The token exchanges this flow composes.
    pub fn tokens(&self) -> &GithubTokens {
        &self.tokens
    }

    /// Begin the flow. Returns the code the operator types into the browser.
    pub fn start<'a>(
        &'a self,
        provider: ProviderName,
        scopes: &'a [String],
    ) -> BoxFuture<'a, Result<DeviceCodeGrant, AdapterError>> {
        Box::pin(async move {
            if provider != ProviderName::GithubCopilot {
                return Err(AdapterError::missing(
                    provider,
                    "this provider does not use the device flow; it needs an \
                     authorization-code redirect",
                ));
            }
            let scope = if scopes.is_empty() {
                "read:user".to_owned()
            } else {
                scopes.join(" ")
            };
            let request = HttpRequest::json(
                GITHUB_DEVICE_CODE_URL,
                &json!({ "client_id": self.client_id, "scope": scope }),
            )
            .header("Accept", "application/json")
            .header("User-Agent", "Waypoint/1.0");
            let body = http_json::send_json(&*self.http, provider, request).await?;
            let device_code = body
                .get("device_code")
                .and_then(Value::as_str)
                .ok_or_else(|| AdapterError::decode(provider, "no device_code in the grant"))?;
            let user_code = body
                .get("user_code")
                .and_then(Value::as_str)
                .ok_or_else(|| AdapterError::decode(provider, "no user_code in the grant"))?;
            Ok(DeviceCodeGrant {
                device_code: device_code.to_owned(),
                user_code: user_code.to_owned(),
                verification_uri: body
                    .get("verification_uri")
                    .and_then(Value::as_str)
                    .unwrap_or("https://github.com/login/device")
                    .to_owned(),
                expires_in: body.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
                // GitHub asks for nothing faster than this; the default is 5s.
                interval: body.get("interval").and_then(Value::as_u64).unwrap_or(5),
            })
        })
    }

    /// Poll once.
    pub fn poll<'a>(
        &'a self,
        device_code: &'a str,
    ) -> BoxFuture<'a, Result<PollResult, AdapterError>> {
        Box::pin(async move {
            let request = HttpRequest::json(
                GITHUB_ACCESS_TOKEN_URL,
                &json!({
                    "client_id": self.client_id,
                    "device_code": device_code,
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                }),
            )
            .header("Accept", "application/json")
            .header("User-Agent", "Waypoint/1.0");
            // Deliberately NOT `send_json`: a non-2xx here still carries the body that says
            // why, and `decide_poll` is the thing that interprets it.
            let response = self
                .http
                .send(request)
                .await
                .map_err(|error| http_json::transport_error(ProviderName::GithubCopilot, error))?;
            let text = response
                .text()
                .await
                .map_err(|error| http_json::transport_error(ProviderName::GithubCopilot, error))?;
            let body = http_json::parse_json(ProviderName::GithubCopilot, &text)?;
            match decide_poll(&body) {
                PollResult::Complete(tokens) => {
                    // Mint the inference token now: the account is useless without it, and
                    // failing here gives a clear error instead of a silently dead account
                    // that 401s on first use.
                    let minted = self.tokens.mint(&tokens.access_token).await?;
                    let email = self.tokens.identity(&tokens.access_token).await;
                    Ok(PollResult::Complete(super::OAuthTokens {
                        email,
                        expires_in: if tokens.expires_in > 0 {
                            tokens.expires_in
                        } else {
                            u64::try_from(minted.remaining_secs(chrono::Utc::now().timestamp()))
                                .unwrap_or(0)
                        },
                        copilot_token: Some(minted.token),
                        copilot_token_expires_at: minted.expires_at,
                        ..tokens
                    }))
                }
                other => Ok(other),
            }
        })
    }
}
