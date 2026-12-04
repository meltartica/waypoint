//! `/providers` — the registry, the per-provider model list, and the sync/test buttons.
//!
//! Ported from `apps/api/src/routes/providers.ts`, split by concern: the catalogue
//! ([`crud`]), the model list ([`models_list`]) and the two provider-facing buttons
//! ([`discovery`]).
//!
//! The split is not cosmetic. The **list** is a pure function over rows and is where
//! `AGENTS.md` §11 trap 7 lives (a disabled model must stay in the list or its switch
//! becomes unreachable), while the sync and the probe are outbound calls that answer what
//! the provider actually said — including "nothing matched the price snapshot", which keeps
//! the stored list instead of overwriting it with an empty one.

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

pub(crate) mod ask;
pub(crate) mod crud;
pub(crate) mod discovery;
pub(crate) mod models_detail;
pub(crate) mod models_list;

/// The dashboard's `/providers` subtree.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    // The literal `models` segment is registered by `models_list` and axum prefers it over
    // nothing else in this subtree; the two `{provider}` paths differ in their suffix.
    Router::new()
        .merge(crud::routes())
        .merge(models_list::routes())
        .merge(discovery::routes())
}
