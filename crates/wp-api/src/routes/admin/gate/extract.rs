//! [`Who`]: the identity extractor, and the tests that hold the gate's behaviour.
//!
//! Split from `gate/mod.rs` at the 300-line budget, along the seam between "read the
//! credential" and "decide what the caller may do". The tests live here because they fire a
//! real router and assert on grant resolution, which is this file's job; the token-spelling
//! drift test stays beside [`super::presented`], the function it guards.

use std::sync::Arc;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::response::Response;
use wp_types::Caller;

use crate::error::ApiError;
use crate::middleware::audit::ActorEmail;
use crate::middleware::auth::{actor_email, caller_from, resolve_grants};
use crate::state::AppState;

use super::presented;

/// The verified identity and its grants for **this** request.
///
/// Cached in the request extensions, so a handler that names both [`Who`] and a permission
/// gate resolves the role once rather than twice.
#[derive(Debug, Clone)]
pub(crate) struct Who {
    /// Who is calling, with the permissions read from the role row right now.
    pub caller: Caller,
    /// The role name, for the audit label only. Never consulted for a decision.
    pub role: String,
}

impl Who {
    /// True when the caller holds `permission`, or the wildcard.
    ///
    /// For **column-level** gating only: a route-level check belongs in the handler's
    /// parameter list, where forgetting it is a compile error.
    pub(crate) fn may(&self, permission: wp_types::permissions::Permission) -> bool {
        self.caller.may(permission)
    }

    /// The caller's user id.
    pub(crate) fn user_id(&self) -> &str {
        &self.caller.user_id
    }

    /// The audit label: `user:<id> (<role>)`, denormalised so deleting the user does not
    /// erase the trail.
    pub(crate) fn actor(&self) -> ActorEmail {
        ActorEmail(actor_email(&self.role, &self.caller.user_id))
    }

    /// Stamp the response with the actor, so a coarse audit entry names who did it.
    ///
    /// Call this on **every mutating** response. Read responses may skip it: nothing is
    /// recorded for a read.
    pub(crate) fn acted(&self, mut response: Response) -> Response {
        response.extensions_mut().insert(self.actor());
        response
    }
}

impl FromRequestParts<Arc<AppState>> for Who {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        if let Some(cached) = parts.extensions.get::<Who>() {
            return Ok(cached.clone());
        }
        let token = presented(parts).ok_or_else(|| {
            ApiError::unauthorized("UNAUTHENTICATED", "Sign in to use this page.")
        })?;
        // Verification is where revocation is checked, so a revoked session is refused
        // here without this file reading a session row.
        let verified = state
            .verifier(state.now_ms())
            .verify(&token)
            .await
            .map_err(ApiError::from)?;
        // **Per request, from the database.** Never a claim.
        let grants = resolve_grants(state, &verified.user_id).await;
        let caller = caller_from(&grants, &verified.user_id, None);
        parts.extensions.insert(caller.clone());
        let who = Who {
            caller,
            role: grants.role,
        };
        parts.extensions.insert(who.clone());
        Ok(who)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use axum::body::Body;
    use axum::http::header::AUTHORIZATION;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::Router;
    use futures::future::BoxFuture;
    use tower::ServiceExt as _;
    use wp_db::queries::permissions::RoleGrant;

    use crate::middleware::protocol_auth::GrantSource;
    use crate::routes::admin::gate::{AccountsManage, UsageView};

    /// A grant source whose answer changes between requests, which is the only way to
    /// state "permissions are read per request, not cached from the token".
    #[derive(Default)]
    struct DemotableGrants {
        demoted: AtomicBool,
        lookups: Mutex<u32>,
    }

    impl GrantSource for DemotableGrants {
        fn grants<'a>(&'a self, user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
            let demoted = self.demoted.load(Ordering::SeqCst);
            if let Ok(mut guard) = self.lookups.lock() {
                *guard += 1;
            }
            Box::pin(async move {
                Some(RoleGrant {
                    role: if demoted { "viewer".into() } else { "operator".into() },
                    permissions: if demoted {
                        vec!["accounts.view".into()]
                    } else {
                        vec!["usage.view".into()]
                    },
                    tenant_id: Some(user_id.to_owned()),
                })
            })
        }
    }

    /// A grant of exactly the wildcard string.
    struct Wildcard;

    impl GrantSource for Wildcard {
        fn grants<'a>(&'a self, _user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
            Box::pin(async {
                Some(RoleGrant {
                    role: "admin".into(),
                    permissions: vec![super::super::WILDCARD.to_owned()],
                    tenant_id: None,
                })
            })
        }
    }

    fn app(state: Arc<AppState>) -> Router {
        Router::new()
            .route("/settings/instance", get(|_: UsageView| async { "read" }))
            .route("/accounts", get(|_: AccountsManage| async { "write" }))
            .with_state(state)
    }

    fn token(state: &AppState) -> String {
        crate::wiring::testing::access_token(state, "user-1", Some("session-1"), 3600)
    }

    async fn fire(app: &Router, token: Option<&str>, path: &'static str) -> (StatusCode, String) {
        let mut request = axum::extract::Request::builder().uri(path);
        if let Some(token) = token {
            request = request.header(AUTHORIZATION, format!("Bearer {token}"));
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).expect("request"))
            .await
            .expect("response");
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .expect("body");
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    /// **Invariant 2.** Authorisation reads permissions resolved per request from the
    /// database, never a JWT claim. The same valid token is accepted, then refused, after
    /// the stored role changes — a claim would keep a demoted user privileged until it
    /// expired, which is the bug this encodes.
    #[tokio::test]
    async fn a_demoted_caller_is_refused_on_the_next_request() {
        let mut state = crate::wiring::testing::state();
        let grants = Arc::new(DemotableGrants::default());
        state.auth.grants = grants.clone();
        let state = Arc::new(state);
        let token = token(&state);
        let app = app(state.clone());

        let (status, _) = fire(&app, Some(&token), "/settings/instance").await;
        assert_eq!(status, StatusCode::OK, "the operator grant lets usage.view through");

        grants.demoted.store(true, Ordering::SeqCst);
        let (status, body) = fire(&app, Some(&token), "/settings/instance").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "the same token, demoted: {body}");
        assert!(body.contains("usage.view"), "the refusal names the permission");
        // And the grants were read twice: nothing was cached across requests.
        assert_eq!(*grants.lookups.lock().expect("lookups"), 2);
    }

    /// A route-level gate refuses a write for a caller who holds only the read grant, so
    /// the narrow role cannot reach the mutating handler at all.
    #[tokio::test]
    async fn a_read_grant_does_not_reach_a_write_route() {
        let state = Arc::new(crate::wiring::testing::state());
        let token = token(&state);
        let (status, body) = fire(&app(state.clone()), Some(&token), "/accounts").await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("accounts.manage"));
    }

    /// No credential is a 401 in the dashboard envelope, not an empty caller: a gate that
    /// let the request through would leave every handler's own lookup as the real check.
    #[tokio::test]
    async fn no_credential_is_a_401_in_the_dashboard_envelope() {
        let state = Arc::new(crate::wiring::testing::state());
        let (status, body) = fire(&app(state), None, "/settings/instance").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let parsed: serde_json::Value = serde_json::from_str(&body).expect("json");
        assert_eq!(parsed["error"]["code"], serde_json::json!("UNAUTHENTICATED"));
    }

    /// The wildcard means "everything, including permissions added later", which is what
    /// keeps a deployment's admin from silently losing each new feature.
    #[tokio::test]
    async fn the_wildcard_gate_holds_any_permission() {
        let mut state = crate::wiring::testing::state();
        state.auth.grants = Arc::new(Wildcard);
        let state = Arc::new(state);
        let token = token(&state);
        let (status, _) = fire(&app(state), Some(&token), "/accounts").await;
        assert_eq!(status, StatusCode::OK);
    }
}
