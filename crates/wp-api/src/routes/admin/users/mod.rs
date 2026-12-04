//! `/users` — the people, the roles, and the five refusals that keep access control reachable.
//!
//! Ported from `apps/api/src/routes/users-admin.ts`. Every guard here exists because editing
//! roles from a UI can lock a deployment out permanently: once the first admin role is edited
//! there is **no bootstrap path**, so the refusals are the feature.
//!
//! | Attempt | Status | Code |
//! |---|---|---|
//! | delete yourself | 409 | `SELF_DELETE` |
//! | delete the last access administrator | 409 | `LAST_ADMIN` |
//! | delete a seeded role | 409 | `SYSTEM_ROLE` |
//! | delete a role someone holds | 409 | `ROLE_IN_USE` |
//! | remove the only role that can manage roles | 409 | `LAST_ROLE_ADMIN` |
//!
//! ## Three files, because they answer three different questions
//!
//! | File | Question |
//! |---|---|
//! | [`guards`] | *may this happen at all?* — pure functions over capabilities, and the tests |
//! | [`roles`] | *what is a role, and how is one written?* |
//! | [`crud`] | *what is a person, and how is one edited?* |
//!
//! A guard that lived in the handler could only be tested against a database. Every one of
//! them is a function of booleans and counts, so `the_five_guards_each_refuse_with_their_own_code`
//! states the whole table above without a Postgres.

use std::sync::Arc;

use axum::routing::{delete, get, patch};
use axum::Router;

use crate::state::AppState;

mod crud;
mod guards;
mod roles;

/// The `/users` subtree. `roles` is a literal and is registered before `{id}`.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/users/roles", get(roles::list).post(roles::add))
        .route(
            "/users/roles/{id}",
            patch(roles::edit).delete(roles::remove),
        )
        .route("/users", get(crud::list))
        .route("/users/{id}/quota", patch(crud::set_quota))
        .route("/users/{id}/role", patch(crud::set_role))
        .route("/users/{id}", delete(crud::remove))
}
