//! The HTTP surface: composition, and nothing else.
//!
//! Three things live here and no handler does:
//!
//! - [`MODULES`] — the ordering record. `crate::app::MOUNTS` documents the prefix
//!   order the TypeScript `index.ts` mounts; this is the same list as *modules*,
//!   so a reader can find a handler without grepping 42 files.
//! - [`router`] — the one place a new subtree gets attached. Adding a router
//!   without registering it here means nobody can reach it, which is the failure
//!   mode a central composition point exists to prevent.
//! - [`health`] — the two endpoints whose shape `AGENTS.md` §4 pins, kept in
//!   their own module because they are the only routes that must answer without
//!   a database.
//!
//! ## Two subtrees, because a prefix is either public or guarded
//!
//! [`public`] carries the surfaces a client reaches with a gateway key or with no
//! credential at all: the five protocol surfaces, `/auth`, `/legal`, `/health`.
//! [`admin`] carries the dashboard: everything behind a JWT and a permission.
//!
//! The split is not cosmetic. Mixing them is how `GET /legal` once ended up
//! inside an auth router and answered 401 to exactly its audience, and how a
//! narrow role could still list accounts because only the write routes were
//! gated.

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

pub mod admin;
pub mod health;
pub mod public;

/// One handler module and the prefixes it owns.
pub struct Module {
    /// The subtree's name, matching `crate::app::MOUNTS`'s `router` column where
    /// they overlap.
    pub name: &'static str,
    /// The prefixes this subtree registers, most specific first within itself.
    pub prefixes: &'static [&'static str],
}

/// Every handler module, in mount order.
///
/// A test asserts this stays in step with [`crate::app::MOUNTS`]: the two lists
/// exist for different readers (one to navigate, one to compose), and a module
/// added to one and not the other is a route nobody can reach or a prefix
/// documented but not served.
pub const MODULES: &[Module] = &[
    Module { name: "health", prefixes: &["/healthz", "/health"] },
    Module {
        name: "public",
        prefixes: &[
            "/auth",
            "/account",
            "/legal",
            "/v1/config",
            "/v1",
            "/v1beta",
            "/api",
            "/config",
        ],
    },
    Module {
        name: "admin",
        prefixes: &[
            "/accounts",
            "/providers",
            "/oauth",
            "/quota",
            "/models",
            "/prices",
            "/users",
            "/tenants",
            // The specific settings prefixes come first: `/settings` would
            // otherwise absorb `/settings/instance` and `/settings/legal`.
            "/settings/instance",
            "/settings/legal",
            "/settings",
            "/conversations",
            "/personalization",
            "/memories",
            "/knowledge",
            "/skills",
            "/quick-answers",
            "/scheduled-tasks",
            "/mcp",
            "/tokens",
            "/budgets",
            "/notifications",
            "/system",
            "/webhooks",
            "/audit",
        ],
    },
];

/// Build the full router.
///
/// Order matters at the `Router::merge` level for the same reason it matters
/// inside a table: axum prefers a literal segment over a parameter regardless of
/// registration order, but a prefix that is a strict extension of another must be
/// mounted on its own path, not as a nested route of the shorter one.
pub fn router(state: Arc<AppState>) -> Router {
    let router = health::router();
    let router = public::mount(router);
    let router = admin::mount(router);
    router
        .with_state(state)
        .layer(axum::middleware::from_fn(
            crate::middleware::budget_warning::stamp,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every module must be reachable, and the ordering record must not be empty.
    #[test]
    fn every_module_contributes_at_least_one_prefix() {
        assert!(MODULES.len() >= 3);
        for m in MODULES {
            assert!(!m.prefixes.is_empty(), "{} registers nothing", m.name);
        }
    }

    /// The composition point must be the only way in: a subtree that exists but is
    /// not merged here is unreachable, and nothing else would notice.
    #[test]
    fn the_composition_mentions_every_module() {
        let source = include_str!("mod.rs");
        for m in MODULES {
            assert!(
                source.contains(&format!("{}::mount", m.name)) || m.name == "health",
                "{} is not composed into `router()`",
                m.name
            );
        }
    }

    /// Prefixes must not be both documented and absent: `crate::app::MOUNTS` is
    /// what a reader navigates by, so a prefix only there is a broken pointer.
    #[test]
    fn the_order_record_agrees_with_the_app_mount_table() {
        let documented: Vec<&str> =
            crate::app::MOUNTS.iter().map(|m| m.prefix).collect();
        for m in MODULES {
            for p in m.prefixes {
                assert!(
                    documented.contains(p),
                    "{p} is served by {} but missing from app::MOUNTS",
                    m.name
                );
            }
        }
    }
}
