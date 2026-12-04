//! Dashboard surfaces: everything behind a JWT **and**, almost always, a permission.
//!
//! What makes a route belong here rather than in [`super::public`]: it needs a
//! dashboard session, and a narrow role must be able to be refused. Both halves
//! are the point — a read route gated only in the sidebar still lets a narrow role
//! list accounts, MCP servers and keys ([`coverage`] proves it for every route in
//! this subtree).
//!
//! ## Where the gate lives, and why it is not a middleware
//!
//! `AGENTS.md` §7 wants the permission checked **per route**, and this crate's
//! `middleware::auth::dashboard_guard` is a `from_fn_with_state` layer that needs the
//! `Arc<AppState>` at construction. [`mount`] is handed `Router<Arc<AppState>>` **without**
//! the value — `routes::router` applies it afterwards — so a layer cannot be built here.
//!
//! The gate is therefore an **extractor**: [`gate::Who`] verifies the token and resolves
//! the caller; each permission is a zero-sized extractor that runs before the handler body
//! ([`gate::AccountsView`] and sixteen siblings). Three consequences, all wanted:
//!
//! - a handler **cannot** be written without naming its gate, because the gate is a
//!   parameter — the "gating only the writes" bug of `AGENTS.md` §7 is a compile error
//!   rather than a review note;
//! - permissions are resolved inside the extractor on **every request**
//!   ([`gate::Who`] calls `middleware::auth::resolve_grants`, the same function the
//!   protocol guard uses), so a demoted user is refused on their next request;
//! - the actor reaches the coarse audit trail through [`gate::Who::acted`], which is the
//!   response-side insertion `middleware::audit` reads.
//!
//! ## Three kinds of file in this directory
//!
//! - [`table`] is the **inventory**: every method, path and declared permission, as data.
//! - `mount` and this doc comment are the **composition**: one place a new router is merged,
//!   so a subtree that exists but is unreachable is a visible omission rather than a
//!   silently missing file.
//! - every other module is handlers for one prefix, and a handler that grows means a file
//!   that grows past the 300-line budget — the splits in this directory are by concern
//!   (`users/{roles,crud,guards}`, `ops/{mcp,audit,webhooks,usage,system,tenants}`,
//!   `person/*` per surface), never on a line boundary.

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

#[allow(unused_imports)] // re-exported for `coverage`, which fires every row, and the tests
pub(crate) use table::{gate_for, probe_path, ROUTES};

pub(crate) mod accounts;
mod budgets;
mod conversations;
mod gate;
mod models_admin;
mod notifications;
mod oauth;
mod ops;
mod person;
mod prices;
mod providers;
mod quota;
mod respond;
mod settings;
mod table;
mod users;

#[cfg(test)]
mod coverage;

/// Attach the dashboard prefixes. Wired into [`super::router`].
pub fn mount(router: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    // Order inside this merge mirrors `crate::app::MOUNTS`: a more specific prefix is
    // merged before the one it extends. axum's trie prefers a literal segment anyway,
    // but a reader diffing this against the mount table should see the same order.
    let dashboard = Router::new()
        .merge(accounts::routes())
        .merge(providers::routes())
        .merge(oauth::routes())
        .merge(quota::routes())
        .merge(models_admin::routes())
        .merge(prices::routes())
        .merge(settings::routes())
        .merge(users::routes())
        .merge(budgets::routes())
        .merge(conversations::routes())
        .merge(person::routes())
        .merge(notifications::routes())
        .merge(ops::routes());
    router.merge(dashboard)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every prefix `routes::MODULES` says this subtree serves has at least one route,
    /// and no route is filed under a prefix the module record does not name. A route
    /// added without touching either list is a route nobody can find.
    #[test]
    fn the_route_table_covers_every_documented_dashboard_prefix() {
        let documented: Vec<&str> = crate::routes::MODULES
            .iter()
            .find(|m| m.name == "admin")
            .expect("the admin module is registered")
            .prefixes
            .to_vec();
        for prefix in &documented {
            assert!(
                ROUTES.iter().any(|entry| entry.path == *prefix
                    || entry.path.starts_with(&format!("{prefix}/"))),
                "{prefix} is documented but no route is served under it"
            );
        }
        for entry in ROUTES {
            assert!(
                documented.iter().any(|prefix| entry.path == *prefix
                    || entry.path.starts_with(&format!("{prefix}/"))),
                "{} {} is served but its prefix is missing from routes::MODULES",
                entry.method,
                entry.path
            );
        }
    }

    /// The two settings prefixes are separate routes with separate gates, which is the
    /// difference between a personal preference and an instance-wide value.
    #[test]
    fn the_three_settings_surfaces_have_three_gates() {
        use wp_types::permissions::Permission;
        assert_eq!(gate_for("PATCH", "/settings"), Some(None), "own preferences, no gate");
        assert_eq!(
            gate_for("PATCH", "/settings/instance"),
            Some(Some(Permission::SettingsManage))
        );
        assert_eq!(
            gate_for("GET", "/settings/legal"),
            Some(Some(Permission::UsageView))
        );
        assert_eq!(
            gate_for("GET", "/settings/instance"),
            Some(Some(Permission::UsageView))
        );
    }
}
