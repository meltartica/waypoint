//! `/accounts` — the credential pool.
//!
//! Ported from `apps/api/src/routes/accounts.ts`. Read is `accounts.view`, every write is
//! `accounts.manage`, and the split is real: a viewer lists the pool and cannot touch it.
//!
//! ## A credential is never returned
//!
//! [`view::account_view`] is the only shape this subtree puts on the wire, and it carries a
//! **prefix** derived from the stored key plus `hasKey`/`hasSession` booleans. The key
//! itself, the OAuth tokens and the session cookie are absent from the projection rather
//! than stripped afterwards, so a new column cannot leak by being added to the row: the
//! projection is an allow-list, and `no_credential_is_ever_projected` fails the moment one
//! appears in it.
//!
//! ## Trap 22, in one place
//!
//! `tokenExpiresAt` is Unix **seconds** (an integer) and `sessionExpiresAt` is a
//! timestamp column (an ISO string). Rendering them the same way puts one of them fifty
//! years out, so the two are shaped by different helpers on purpose.
//!
//! ## Two files
//!
//! [`view`] is the projection and the provider lookup — pure, and where the tests live.
//! [`crud`] is the five writes and the credential probe.

use std::sync::Arc;

use axum::routing::{get, patch, post};
use axum::Router;

use crate::state::AppState;

mod crud;
mod view;

/// The one wire shape for an account, reused by the sign-in flows so an account created by
/// `/oauth` is rendered exactly like one created by `/accounts`.
pub(crate) use view::account_view;

#[cfg(test)]
pub(crate) use view::row_with_secret;

/// The dashboard's `/accounts` subtree.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/accounts", get(crud::list).post(crud::create))
        .route("/accounts/bulk", post(crud::bulk))
        .route("/accounts/{id}", patch(crud::update).delete(crud::remove))
        .route("/accounts/{id}/toggle", patch(crud::toggle))
        .route("/accounts/{id}/test", post(crud::probe))
}
