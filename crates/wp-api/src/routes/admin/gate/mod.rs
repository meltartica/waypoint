//! The route gate, split into the identity extractor and the permission extractors.
//!
//! ## Why an extractor and not a layer
//!
//! `middleware::auth::dashboard_guard` is a `from_fn_with_state` middleware, which needs the
//! `Arc<AppState>` **at construction**. [`super::mount`] is handed a
//! `Router<Arc<AppState>>` before the state exists (`routes::router` applies it), so a
//! layer cannot be built here. An extractor can: `FromRequestParts<Arc<AppState>>` receives
//! the state as a parameter on every request.
//!
//! ## Three behaviours, each of which was a shipped bug in the TypeScript
//!
//! 1. **Permissions are resolved per request from the database.** [`Who`] calls
//!    `middleware::auth::resolve_grants`, the *same* function the protocol guard uses.
//!    A JWT claim would keep a demoted user privileged until the token expired.
//! 2. **Reads are gated exactly like writes.** The gate is a handler parameter, so a route
//!    without one is a route whose handler was written without thinking about access —
//!    and [`super::coverage`] fires every declared route to prove it refuses.
//! 3. **The actor is named on the response.** [`Who::acted`] inserts
//!    [`crate::middleware::audit::ActorEmail`] into the response extensions, which is where
//!    `middleware::audit` reads it. The TS fixed this with a `WeakMap<Request, actor>`
//!    because a mounted router got its own context; here one place writes the extension
//!    and one place reads it.
//!
//! ## Three files, three jobs
//!
//! | File | Holds |
//! |---|---|
//! | this one | token presentation ([`presented`]) and the refusal shape ([`denied`]) |
//! | [`extract`] | [`Who`]: verification, grant resolution, the audit stamp |
//! | [`macros`] | the `gates!` macro and the seventeen permission structs it declares |

use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use wp_types::permissions::Permission;

use crate::error::ApiError;

mod extract;
mod macros;

pub(crate) use extract::Who;
#[allow(unused_imports)] // the full seventeen, so a route may name any of them
pub(crate) use macros::{
    AccountsManage, AccountsView, KeysManage, KeysView, McpInvoke, McpManage, McpView,
    ModelsManage, ModelsView, PricesSync, QuotaView, RolesManage, SettingsManage, UsageView,
    UsageViewAll, UsersManage, UsersView,
};

/// The wildcard grant: everything, including permissions added later.
#[allow(dead_code)] // the extractor's own drift test is the reason it is a value
pub(crate) const WILDCARD: &str = wp_types::permissions::WILDCARD;

/// The credential on this request: `Authorization: Bearer …`, else `x-api-key`.
///
/// Mirrors `middleware::auth::presented_token` for the `Parts` shape an extractor sees.
/// `extract::tests::the_two_token_readers_agree_on_every_spelling` fails the moment the two
/// diverge, which is the reason duplicating them is safe.
pub(crate) fn presented(parts: &Parts) -> Option<String> {
    if let Some(value) = parts
        .headers
        .get(AUTHORIZATION)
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

/// Refuse the request unless the caller holds `permission`.
///
/// A 403 that **names the permission**, not the role: a role name in a refusal tells the
/// caller what to ask an operator for, and the operator edits permissions.
pub(crate) fn denied(permission: Permission) -> ApiError {
    ApiError::forbidden(
        "FORBIDDEN",
        format!("Missing permission: {}", permission.as_str()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    /// The two token readers must agree, or a route reached through the layer and one
    /// reached through the extractor would disagree about who is calling.
    #[test]
    fn the_two_token_readers_agree_on_every_spelling() {
        let cases: [[(&str, &str); 2]; 4] = [
            [("authorization", "Bearer abc.def.ghi"), ("", "")],
            [("x-api-key", "wp-live-1"), ("", "")],
            [("authorization", "Basic nope"), ("x-api-key", "wp-live-2")],
            [("", ""), ("", "")],
        ];
        for headers in cases {
            let mut builder = axum::extract::Request::builder().uri("/x");
            for (name, value) in headers {
                if !name.is_empty() {
                    builder = builder.header(name, value);
                }
            }
            let request = builder.body(Body::empty()).expect("request");
            let layer_value =
                crate::middleware::auth::presented_token(&request).map(str::to_owned);
            let (parts, _) = request.into_parts();
            assert_eq!(
                presented(&parts),
                layer_value,
                "the extractor and the layer disagree for {headers:?}"
            );
        }
    }

    /// A refusal names the permission, so an operator can grant exactly it.
    #[test]
    fn a_refusal_names_the_permission_it_wanted() {
        let err = denied(Permission::AccountsManage);
        assert_eq!(err.status(), 403);
        assert!(err.message().contains("accounts.manage"), "{}", err.message());
    }
}
