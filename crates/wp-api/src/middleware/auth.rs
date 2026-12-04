//! The dashboard JWT guard.
//!
//! Ported from `apps/api/src/middleware/auth.ts`. Three things it does, and the
//! order is the reason it is one function:
//!
//! 1. **Verify the token**, which is where revocation is checked — inside
//!    `wp_auth::Verifier`, not here. `AGENTS.md` §7 is explicit: checking
//!    `revoked_at` in middleware would mean a "Revoke" button ended exactly one of
//!    the four ways a token can be presented. Every surface that calls the same
//!    verifier inherits it ([`crate::middleware::protocol_auth`] is the other one).
//! 2. **Resolve permissions per request from the database**, never from a JWT claim.
//!    A claim keeps a demoted user privileged until it expires.
//! 3. **Name the actor on the response**, so the coarse audit trail has an actor for
//!    the requests a mounted router handled. This is the Rust equivalent of the TS
//!    `WeakMap<Request, actor>` fix.
//!
//! ## What this guard does *not* decide
//!
//! Permission. `AGENTS.md` §4 gives two routes no gate at all (`/account` — a viewer
//! must be able to change their own password — and `/settings` for own preferences),
//! and every other route checks a permission in its handler. A guard that required
//! one would make `/account` unusable.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use wp_types::{Caller, CallerKind};
use wp_db::queries::permissions::RoleGrant;

use crate::error::ApiError;
use crate::middleware::audit::ActorEmail;
use crate::state::AppState;

/// The `sub`-carrying credential's shape: three base64url segments.
pub const JWT_SEGMENTS: usize = 3;

/// The `Authorization: Bearer …` value, or the `x-api-key` header.
///
/// Both spellings are accepted on the protocol surfaces because the Anthropic and
/// Gemini clients use `x-api-key` and `?key=` respectively; the dashboard uses
/// `Bearer`. Returning the first present value keeps the precedence in one place.
pub fn presented_token(request: &Request) -> Option<&str> {
    if let Some(value) = request
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        if let Some(token) = value.strip_prefix("Bearer ").map(str::trim) {
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    request
        .headers()
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|token| !token.is_empty())
}

/// Whether a presented token is a dashboard JWT rather than a gateway key.
///
/// Structural, not a prefix: a gateway key is an opaque string this gateway hashes,
/// and a JWT is three dot-separated segments. Guessing from a `wp-` prefix would
/// break the moment someone imports keys from another deployment.
pub fn looks_like_jwt(token: &str) -> bool {
    token.split('.').count() == JWT_SEGMENTS
}

/// Resolve a user's grants, or the fail-closed empty grant.
///
/// **One function, called by both guards.** That is the fix for the documented bug:
/// `requireCaller` once set `userId` but left `permissions` empty, which denied every
/// key-authenticated request and made the MCP gate inert rather than restricted. Two
/// copies of this logic is how that happened.
pub async fn resolve_grants(state: &AppState, user_id: &str) -> RoleGrant {
    match state.auth.grants.grants(user_id).await {
        Some(grant) => grant,
        // A deleted user whose token has not expired yet. The empty grant is the
        // part that matters; the role name is meaningless once the row is gone.
        None => RoleGrant::denied(),
    }
}

/// Build the caller a handler sees.
pub fn caller_from(grants: &RoleGrant, user_id: &str, key: Option<KeyIdentity<'_>>) -> Caller {
    let (kind, gateway_key_id, mcp_default, no_log) = match key {
        Some(key) => (CallerKind::GatewayKey, Some(key.id.to_owned()), key.mcp_default, key.no_log),
        None => (CallerKind::DashboardUser, None, false, false),
    };
    Caller {
        user_id: user_id.to_owned(),
        gateway_key_id,
        kind,
        // Resolved from the row, never from a claim, and never left empty for a real
        // role: an empty list denies everything, which reads as "inert gate".
        permissions: grants.permissions.clone(),
        mcp_default,
        no_log,
        tenant_id: grants.tenant_id.clone(),
    }
}

/// The three fields a gateway key contributes to a [`Caller`].
#[derive(Debug, Clone, Copy)]
pub struct KeyIdentity<'a> {
    /// The key row id.
    pub id: &'a str,
    /// The key's default for the MCP agent loop.
    pub mcp_default: bool,
    /// When true, nothing about this request is persisted.
    pub no_log: bool,
}

/// The dashboard guard: verify, resolve, name the actor.
pub async fn dashboard_guard(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let presented = match presented_token(&request) {
        Some(token) => token.to_owned(),
        None => return ApiError::unauthorized("UNAUTHENTICATED", "Sign in to use this page.").into_response(),
    };
    let now = state.now_ms();
    let verified = match state.verifier(now).verify(&presented).await {
        Ok(verified) => verified,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let grants = resolve_grants(&state, &verified.user_id).await;
    let caller = caller_from(&grants, &verified.user_id, None);
    request.extensions_mut().insert(caller.clone());
    let mut response = next.run(request).await;
    // A denormalised email, so deleting the user does not erase what they did.
    response
        .extensions_mut()
        .insert(ActorEmail(actor_email(&grants.role, &verified.user_id)));
    response
}

/// The actor label the trail records.
///
/// The row's email is not on [`RoleGrant`] (it is one indexed read that only the
/// audit and the account page need), so the user id is used as the label. It is
/// stable, it survives a rename, and it is never a credential.
pub fn actor_email(role: &str, user_id: &str) -> String {
    if role.is_empty() {
        format!("user:{user_id}")
    } else {
        format!("user:{user_id} ({role})")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::Router;
    use tower::ServiceExt as _;

    /// Echoes the resolved caller, which is what a handler reads from the extensions.
    async fn whoami(request: Request) -> Response {
        match request.extensions().get::<Caller>() {
            Some(caller) => format!("{}:{}", caller.user_id, caller.permissions.len()).into_response(),
            None => "anonymous".into_response(),
        }
    }

    fn app(state: Arc<AppState>) -> Router {
        Router::new()
            .route("/account", get(whoami))
            .layer(axum::middleware::from_fn_with_state(state, dashboard_guard))
    }

    fn request_with(token: &str) -> Request {
        Request::builder()
            .uri("/account")
            .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .expect("request")
    }

    /// The guard puts a caller **with its permissions** on the request. The role
    /// resolution is the part the TS once got wrong in `requireCaller`; here the two
    /// guards share [`resolve_grants`], so fixing it once fixes both.
    #[tokio::test]
    async fn the_dashboard_guard_sets_the_caller_and_its_permissions() {
        let state = Arc::new(crate::wiring::testing::state());
        let token = crate::wiring::testing::access_token(&state, "user-1", Some("session-1"), 3600);
        let response = app(state).oneshot(request_with(&token)).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 1024).await.expect("body");
        assert_eq!(&body[..], b"user-1:2", "the caller carries the role's two grants");
    }

    /// No credential is a 401 with the dashboard envelope, not an empty context: a
    /// guard that let the request through would make every handler's `Caller` lookup
    /// the real gate, and one forgotten lookup is one open route.
    #[tokio::test]
    async fn a_request_with_no_credential_is_refused() {
        let state = Arc::new(crate::wiring::testing::state());
        let response = app(state)
            .oneshot(
                Request::builder()
                    .uri("/account")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(response.into_body(), 1024).await.expect("body");
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(parsed["success"], serde_json::json!(false));
        assert_eq!(parsed["error"]["code"], serde_json::json!("UNAUTHENTICATED"));
    }

    /// A token whose **session** was revoked is refused here, and the reason is
    /// inside verification: the guard itself never reads `revoked_at`.
    #[tokio::test]
    async fn a_revoked_session_is_refused_by_verification_not_by_this_guard() {
        let mut state = crate::wiring::testing::state();
        state.auth.session_store = crate::wiring::testing::SessionStoreStub::revoked("session-1");
        let state = Arc::new(state);
        let token = crate::wiring::testing::access_token(&state, "user-1", Some("session-1"), 3600);
        let response = app(state).oneshot(request_with(&token)).await.expect("response");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    /// The structural split between the two credential kinds, which is what decides
    /// whether the caller is a user or a key.
    #[test]
    fn a_jwt_is_recognised_by_its_segments_and_a_key_is_not() {
        assert!(looks_like_jwt("aaa.bbb.ccc"));
        assert!(!looks_like_jwt("wp-live-abc123"));
        assert!(!looks_like_jwt("aaa.bbb"));
    }

    /// The key identity comes from the row and nothing else: a key request is a
    /// different kind, carries its id, and inherits its own no-log default.
    #[test]
    fn a_key_caller_carries_its_id_and_its_defaults() {
        let grant = RoleGrant {
            role: "operator".into(),
            permissions: vec!["mcp.invoke".into()],
            tenant_id: Some("t1".into()),
        };
        let caller = caller_from(
            &grant,
            "u1",
            Some(KeyIdentity { id: "k1", mcp_default: true, no_log: true }),
        );
        assert_eq!(caller.kind, CallerKind::GatewayKey);
        assert_eq!(caller.gateway_key_id.as_deref(), Some("k1"));
        assert_eq!(caller.permissions, vec!["mcp.invoke".to_owned()]);
        assert!(caller.mcp_default && caller.no_log);
        assert_eq!(caller.tenant_id.as_deref(), Some("t1"));
    }
}
