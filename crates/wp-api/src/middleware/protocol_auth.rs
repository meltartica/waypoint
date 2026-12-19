//! `requireCaller`: a gateway key **or** a dashboard JWT, with per-key policy
//! first.
//!
//! Ported from `apps/api/src/middleware/protocol-auth.ts`, which `AGENTS.md` §6
//! describes in one sentence and spends the rest of the paragraph on the two bugs it
//! had:
//!
//! 1. **Per-key policy runs before the role lookup.** A throttled request must spend
//!    no database round trip: the budget, the rate-limit window, the model
//!    allow-list, the schedule and the per-key concurrency cap are all decided from
//!    the key row this request already resolved. Only a request that survives all
//!    five is worth a second read.
//! 2. **Permissions resolve exactly as the dashboard guard does.** An earlier version
//!    set `userId` but left `permissions` empty, which denied every key-authenticated
//!    request and made the MCP gate *inert* rather than restricted. Both guards now
//!    call [`crate::middleware::auth::resolve_grants`] and
//!    [`crate::middleware::auth::caller_from`], so a fix reaches both.
//!
//! ## Why the two credential kinds share one guard
//!
//! The OpenAI surface accepts a Bearer key **or** a dashboard JWT, and the Gemini
//! surface accepts `x-goog-api-key`. Splitting them into two guards is how one of
//! them ends up without revocation checking — which is invariant 5: the check lives
//! inside [`wp_auth::Verifier`], and this guard reaches it through
//! [`crate::state::AppState::verifier`] for both kinds of caller.
//!
//! ## The seams
//!
//! Three, so the ordering is provable offline: [`KeySource`] resolves the digest,
//! [`GrantSource`] resolves the role, [`KeyPolicy`] decides the five per-key
//! refusals. A test counts the second one and refuses at the third, which is the
//! only way to assert "no round trip" rather than hope for it.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::Method;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use futures::future::BoxFuture;
use wp_types::Caller;
use wp_db::models::GatewayKeyRow;
use wp_db::queries::gateway_key::ResolvedKey;
use wp_db::queries::permissions::RoleGrant;

use crate::error::ApiError;
use crate::middleware::audit::ActorEmail;
use crate::middleware::auth::{caller_from, looks_like_jwt, presented_token, resolve_grants, KeyIdentity};
use crate::middleware::generation::{claim_key_slot, KeyClaim};
use crate::state::AppState;

/// A boxed future, so these seams stay object-safe without a macro crate.
pub type BoxFutureResult<'a, T> = BoxFuture<'a, T>;

/// Where a gateway key row comes from.
pub trait KeySource: Send + Sync {
    /// Resolve a presented **digest** to a usable key, grace window included.
    fn resolve<'a>(&'a self, presented_digest: &'a str) -> BoxFutureResult<'a, Option<ResolvedKey>>;
}

/// Where a user's permissions come from. One read per authenticated request.
pub trait GrantSource: Send + Sync {
    /// The role's grants, or `None` when the user row is gone.
    fn grants<'a>(&'a self, user_id: &'a str) -> BoxFutureResult<'a, Option<RoleGrant>>;
}

/// What a per-key policy is allowed to look at.
///
/// The path and the method, and nothing else: the policy is decided from the key row
/// plus the request's shape, so it cannot depend on the body (which has not been
/// parsed) or on the role (which is the read this ordering avoids).
#[derive(Debug, Clone, Copy)]
pub struct PolicyInput<'a> {
    /// The matched path.
    pub path: &'a str,
    /// The request method.
    pub method: &'a Method,
}

/// What a per-key policy decided.
#[derive(Debug, Clone)]
pub enum PolicyVerdict {
    /// The request may proceed to the role lookup.
    Allow,
    /// Proceed, and stamp this value as `X-Waypoint-Budget-Warning` on the response.
    Warn(String),
    /// Refuse, with the status and envelope already decided.
    ///
    /// `429 budget_exceeded` carries **no** `Retry-After`: the wait is the rest of a
    /// billing period and a seconds header would be a lie (`AGENTS.md` §9).
    Refuse(ApiError),
}

/// The five per-key refusals, in the order `AGENTS.md` §6 states them.
pub trait KeyPolicy: Send + Sync {
    /// Budget → rate limit → allowed models → schedule → concurrency.
    fn evaluate<'a>(
        &'a self,
        key: &'a GatewayKeyRow,
        input: &'a PolicyInput<'a>,
    ) -> BoxFutureResult<'a, PolicyVerdict>;
}

/// A policy that allows everything. The production policy lives in
/// [`crate::wiring::key_policy`].
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowAll;

impl KeyPolicy for AllowAll {
    fn evaluate<'a>(
        &'a self,
        _key: &'a GatewayKeyRow,
        _input: &'a PolicyInput<'a>,
    ) -> BoxFutureResult<'a, PolicyVerdict> {
        Box::pin(async { PolicyVerdict::Allow })
    }
}

/// The protocol guard.
pub async fn protocol_guard(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let Some(presented) = presented_token(&request).map(str::to_owned) else {
        return ApiError::unauthorized("invalid_api_key", "No credential was presented.").into_response();
    };
    if looks_like_jwt(&presented) {
        return dashboard_caller(state, request, next, &presented).await;
    }
    key_caller(state, request, next, &presented).await
}

/// A dashboard JWT on a protocol surface: the same verifier, so the same revocation
/// check, so no surface can be a way around a revoke.
async fn dashboard_caller(
    state: Arc<AppState>,
    mut request: Request,
    next: Next,
    token: &str,
) -> Response {
    let verified = match state.verifier(state.now_ms()).verify(token).await {
        Ok(verified) => verified,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let warning = match crate::middleware::budget_warning::guard_dashboard(
        &state,
        request.uri().path(),
        &verified.user_id,
    )
    .await
    {
        Ok(warning) => warning,
        Err(err) => return err.into_response(),
    };
    let grants = resolve_grants(&state, &verified.user_id).await;
    let caller = caller_from(&grants, &verified.user_id, None);
    request.extensions_mut().insert(caller);
    let mut response = next.run(request).await;
    if let Some(value) = warning {
        crate::middleware::budget_warning::apply(&mut response, &value);
    }
    response
        .extensions_mut()
        .insert(ActorEmail(crate::middleware::auth::actor_email(&grants.role, &verified.user_id)));
    response
}

/// A gateway key: policy, then concurrency, then the role.
async fn key_caller(
    state: Arc<AppState>,
    mut request: Request,
    next: Next,
    presented: &str,
) -> Response {
    // The digest, not the secret: `gateway_keys.key_hash` is a SHA-256 hex digest.
    let digest = wp_core::sha256_hex(presented);
    let resolved = match state.auth.keys.resolve(&digest).await {
        Some(resolved) => resolved,
        None => {
            // One answer for "no such key", "revoked" and "expired": telling an
            // unauthenticated caller which of the three applied is an oracle.
            return ApiError::unauthorized("invalid_api_key", "That API key is not valid.")
                .into_response();
        }
    };
    let key = &resolved.key;

    // 1. Per-key policy, from the row we already hold. A refusal here costs no
    //    second read, which is the invariant the spy in the tests counts.
    let input = PolicyInput { path: request.uri().path(), method: request.method() };
    let warning = match state.auth.key_policy.evaluate(key, &input).await {
        PolicyVerdict::Refuse(err) => return err.into_response(),
        PolicyVerdict::Warn(value) => Some(value),
        PolicyVerdict::Allow => None,
    };

    // 2. The per-key concurrency slot. Claimed before the role lookup for the same
    //    reason, and released by the admission service when the body ends.
    if let KeyClaim::Refused { in_flight, limit } = claim_key_slot(
        &request,
        state.infra.admission.keys(),
        &key.id,
        key.max_sessions,
    ) {
        return ApiError::rate_limited(
            "rate_limit_exceeded",
            format!("This key is at its limit of {limit} concurrent requests ({in_flight} in flight)."),
            Some(1),
        )
        .into_response();
    }

    // 3. Only now is a role read worth a round trip.
    let grants = resolve_grants(&state, &key.user_id).await;
    let identity = KeyIdentity {
        id: &key.id,
        mcp_default: key.mcp_default,
        no_log: key.no_log,
    };
    let caller: Caller = caller_from(&grants, &key.user_id, Some(identity));
    request.extensions_mut().insert(caller);
    let mut response = next.run(request).await;
    if let Some(value) = warning {
        crate::middleware::budget_warning::apply(&mut response, &value);
    }
    // The grace-window signal: a request served by the retired digest tells its
    // holder that the key is about to stop working.
    if resolved.used_previous {
        if let Some(expires) = key.previous_key_expires_at {
            response.headers_mut().insert(
                "x-waypoint-key-rotated",
                axum::http::HeaderValue::from_static("1"),
            );
            if let Ok(value) = axum::http::HeaderValue::from_str(&expires.to_string()) {
                response.headers_mut().insert("x-waypoint-key-expires", value);
            }
        }
    }
    response.extensions_mut().insert(ActorEmail(crate::middleware::auth::actor_email(
        &grants.role,
        &key.user_id,
    )));
    response
}

/// The digest a presented key hashes to, exposed so the key-creation route and the
/// guard cannot disagree about the algorithm.
pub fn key_digest(presented: &str) -> String {
    wp_core::sha256_hex(presented)
}

#[cfg(test)]
mod tests;
