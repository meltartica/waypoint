//! Route-level authentication as an **extractor**.
//!
//! ## Why an extractor and not a middleware layer
//!
//! `crate::middleware::protocol_auth::protocol_guard` is the canonical guard and it takes
//! `State<Arc<AppState>>`. A subtree cannot attach it: `routes::router` applies
//! `.with_state(..)` **after** `public::mount` returns, so at mount time the router has a
//! state *type* and no value, and `axum::middleware::from_fn` extracts from `()`. An
//! extractor runs after the state is applied, which makes it the only place a subtree can
//! authenticate without the state value.
//!
//! ## A refusal is a value, so the surface can spell it
//!
//! Each extractor's rejection is a [`CallerError`], not a finished response. That is trap 2
//! at the *extractor*: a missing credential on `/api/chat` used to be answered with the
//! dashboard's `{success:false}`, which an Ollama client cannot parse, and on
//! `/v1beta/models/*` with a body carrying no `error.status` at all. A protocol handler takes
//! `Result<ProtocolAuth, CallerError>` and renders `in_protocol(..)`, so there is one
//! credential check and five correct envelopes.
//!
//! ## What is shared, and what is not
//!
//! Everything that decides *who* the caller is is shared: the token shape
//! ([`looks_like_jwt`]), the session-and-revocation check ([`AppState::verifier`]), the key
//! digest and grace window ([`KeySource::resolve`]), the five per-key refusals
//! ([`KeyPolicy::evaluate`]), the same concurrency claim, and the same
//! [`resolve_grants`]/[`caller_from`] pair. What is *not* shared is the wiring order, which
//! lives in those two functions — the reason `AGENTS.md` §6 names them as the fix for the
//! "empty permissions" bug is that both copy the same two helpers, and this does too.
//!
//! ## What it writes to the request
//!
//! The [`Caller`], so a handler reads it exactly as it would from a middleware-stacked
//! request (`common::caller`), and the session claim, which `/account` needs to answer
//! "which of these rows is me". Nothing is written on a refusal.

use std::sync::Arc;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;

use wp_types::Caller;
use wp_stream::Cancellation;

use crate::middleware::generation::KeyClaim;
use crate::middleware::auth::{caller_from, looks_like_jwt, resolve_grants, KeyIdentity};
use crate::middleware::protocol_auth::PolicyInput;
use crate::state::AppState;

use super::{CallerError, SessionClaim};

/// The `Authorization: Bearer …` value, or `x-api-key`.
///
/// The same precedence as [`crate::middleware::auth::presented_token`]: the dashboard and
/// the OpenAI clients use `Bearer`, the Anthropic client uses `x-api-key`.
fn presented(parts: &Parts) -> Option<String> {
    if let Some(value) = parts
        .headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        if let Some(token) = value.strip_prefix("Bearer ").map(str::trim) {
            if !token.is_empty() {
                return Some(token.to_owned());
            }
        }
    }
    parts
        .headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
}

/// The Gemini credential: `x-goog-api-key`, then `?key=`, then the ordinary two.
///
/// Gemini's own clients put the key in the query string, which is why the surface accepts
/// it there; it is deliberately last in line so a header always wins over a URL that may end
/// up in a log.
fn presented_with_query(parts: &Parts) -> Option<String> {
    if let Some(token) = parts
        .headers
        .get("x-goog-api-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        return Some(token.to_owned());
    }
    let query = parts.uri.query().unwrap_or_default();
    for pair in query.split('&') {
        if let Some(value) = pair.strip_prefix("key=") {
            if !value.is_empty() {
                return Some(value.to_owned());
            }
        }
    }
    presented(parts)
}

/// Verify a dashboard JWT and write the caller.
async fn dashboard(state: &Arc<AppState>, parts: &mut Parts, token: &str) -> Result<Caller, CallerError> {
    let verified = state
        .verifier(state.now_ms())
        .verify(token)
        .await
        .map_err(CallerError::from)?;
    crate::middleware::budget_warning::guard_dashboard_parts(state, parts, &verified.user_id).await.map_err(CallerError::from)?;
    let grants = resolve_grants(state, &verified.user_id).await;
    let caller = caller_from(&grants, &verified.user_id, None);
    parts.extensions.insert(caller.clone());
    if let Some(session) = verified.session_id.clone() {
        parts.extensions.insert(SessionClaim(session));
    }
    Ok(caller)
}

/// Verify a gateway key: policy, then the per-key slot, then the role.
///
/// The order is the invariant (`AGENTS.md` §6): a throttled request must spend no database
/// round trip, so the five per-key refusals are decided from the row this request already
/// resolved.
async fn gateway(state: &Arc<AppState>, parts: &mut Parts, presented: &str) -> Result<Caller, CallerError> {
    let digest = crate::middleware::protocol_auth::key_digest(presented);
    let Some(resolved) = state.auth.keys.resolve(&digest).await else {
        return Err(CallerError::unauthorized("That API key is not valid."));
    };
    let key = &resolved.key;
    let input = PolicyInput {
        path: parts.uri.path(),
        method: &parts.method,
    };
    let verdict = state.auth.key_policy.evaluate(key, &input).await;
    let warning = crate::middleware::budget_warning::decode(verdict).map_err(CallerError::from)?;
    let claim = claim_slot(state, parts, &key.id, key.max_sessions);
    if let KeyClaim::Refused { in_flight, limit } = claim {
        return Err(CallerError::new(
            429,
            "rate_limit_exceeded",
            format!("This key is at its limit of {limit} concurrent requests ({in_flight} in flight)."),
        ));
    }
    crate::middleware::budget_warning::attach(parts, warning);
    let grants = resolve_grants(state, &key.user_id).await;
    let identity = KeyIdentity {
        id: &key.id,
        mcp_default: key.mcp_default,
        no_log: key.no_log,
    };
    let caller = caller_from(&grants, &key.user_id, Some(identity));
    parts.extensions.insert(caller.clone());
    // The grace-window signal rides on the caller's response, which an extractor cannot
    // touch; the row is where an operator looks for it, and `previous_key_expires_at` is
    // reported by the key list.
    Ok(caller)
}

/// Claim the key's concurrency slot from the parts, mirroring [`claim_key_slot`].
fn claim_slot(
    state: &Arc<AppState>,
    parts: &Parts,
    key_id: &str,
    max_sessions: i32,
) -> KeyClaim {
    if !crate::middleware::generation::is_generation_path(parts.uri.path()) {
        return KeyClaim::Free;
    }
    let Some(set) = parts
        .extensions
        .get::<Arc<crate::middleware::release::ReleaseSet>>()
        .cloned()
    else {
        // No `ReleaseSet` means this request did not go through the admission service, so
        // counting it would increment a counter nothing drains — a permanent lockout.
        return KeyClaim::Uncounted;
    };
    state.infra.admission.keys().claim(
        &set,
        key_id,
        crate::middleware::generation::parse_max_sessions(max_sessions),
    )
}

/// The credential reader both extractors share.
async fn authenticate(
    state: &Arc<AppState>,
    parts: &mut Parts,
    allow_query_key: bool,
) -> Result<Caller, CallerError> {
    let presented = if allow_query_key {
        presented_with_query(parts)
    } else {
        presented(parts)
    };
    let Some(token) = presented else {
        return Err(CallerError::unauthorized("No credential was presented."));
    };
    if looks_like_jwt(&token) {
        return dashboard(state, parts, &token).await;
    }
    gateway(state, parts, &token).await
}

/// A protocol surface's caller: a gateway key **or** a dashboard JWT.
///
/// The handler takes this as `Result<ProtocolAuth, CallerError>` and renders the refusal with
/// `in_protocol`, so the same check answers in the caller's own envelope (trap 2). A bare
/// extractor position would render the dashboard envelope instead.
#[derive(Debug, Clone, Copy)]
pub struct ProtocolAuth;

impl FromRequestParts<Arc<AppState>> for ProtocolAuth {
    type Rejection = CallerError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        authenticate(state, parts, false).await?;
        Ok(Self)
    }
}

/// The Gemini surface's caller: the same, plus `x-goog-api-key` and `?key=`.
#[derive(Debug, Clone, Copy)]
pub struct GeminiAuth;

impl FromRequestParts<Arc<AppState>> for GeminiAuth {
    type Rejection = CallerError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        authenticate(state, parts, true).await?;
        Ok(Self)
    }
}

/// A dashboard caller: a JWT. A gateway key may not manage keys or an account.
///
/// Structural rather than a permission: rotating keys and changing "my" password act on the
/// person, and a key carries no session to act on.
#[derive(Debug, Clone, Copy)]
pub struct DashboardAuth;

impl FromRequestParts<Arc<AppState>> for DashboardAuth {
    type Rejection = CallerError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let Some(token) = presented(parts) else {
            return Err(CallerError::unauthorized("Sign in to use this page."));
        };
        if !looks_like_jwt(&token) {
            return Err(CallerError::unauthorized(
                "This page needs a dashboard session; an API key cannot manage keys or an account.",
            ));
        }
        dashboard(state, parts, &token).await?;
        Ok(Self)
    }
}

/// A provider-config caller: a dashboard JWT, **or** a gateway key flagged `configManage`.
///
/// Two guards, one handler set: the flag decides *whether a key may ask*, and the
/// `providers.manage` permission (checked in the handler) decides *whether its owner may*. A
/// key that could repoint a provider without the owner's permission would let a leaked client
/// credential send that provider's traffic somewhere else.
#[derive(Debug, Clone, Copy)]
pub struct ConfigAuth;

impl FromRequestParts<Arc<AppState>> for ConfigAuth {
    type Rejection = CallerError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let Some(token) = presented(parts) else {
            return Err(CallerError::unauthorized("No credential was presented."));
        };
        if looks_like_jwt(&token) {
            dashboard(state, parts, &token).await?;
            return Ok(Self);
        }
        let digest = crate::middleware::protocol_auth::key_digest(&token);
        let Some(resolved) = state.auth.keys.resolve(&digest).await else {
            return Err(CallerError::unauthorized("That API key is not valid."));
        };
        if !resolved.key.config_manage {
            return Err(CallerError::forbidden(
                "This key is not allowed to manage provider configuration.",
            ));
        }
        gateway(state, parts, &token).await?;
        Ok(Self)
    }
}

/// The cancellation flag, as an extractor, so a handler never builds one by accident.
#[derive(Debug, Clone)]
pub struct RequestCancellation(pub Cancellation);

impl FromRequestParts<Arc<AppState>> for RequestCancellation {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<Cancellation>()
                .cloned()
                .unwrap_or_default(),
        ))
    }
}


