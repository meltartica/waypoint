//! `/settings`, `/settings/instance`, `/settings/legal` — three surfaces, three audiences.
//!
//! They share a prefix and nothing else, which is why they are not one router
//! (`AGENTS.md` §4):
//!
//! | Surface | Audience | Gate |
//! |---|---|---|
//! | [`user_prefs`] | the signed-in person | **none** — a viewer must be able to set their own theme |
//! | [`instance`] | an operator | `usage.view` to read, `settings.manage` to write |
//! | [`legal`] | an operator | `usage.view` / `settings.manage` |
//!
//! Mounting them on separate absolute paths rather than nesting one under `/settings` is
//! deliberate: a nested router would inherit `/settings`'s no-gate layer, and an instance
//! write would be reachable by anyone.

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

pub(crate) mod instance;
pub(crate) mod legal;
pub(crate) mod user_prefs;

/// The three settings surfaces.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .merge(instance::routes())
        .merge(legal::routes())
        .merge(user_prefs::routes())
}
