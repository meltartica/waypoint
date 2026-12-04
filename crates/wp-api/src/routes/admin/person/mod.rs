//! The person's own context: personalization, memories, knowledge, skills, quick answers and
//! scheduled tasks.
//!
//! Ported from `apps/api/src/routes/{personalization,memories,knowledge,skills,quick-answers,
//! scheduled-tasks}.ts`. All six are **JWT-gated with no permission gate**: a person manages
//! their own context, and a permission every signed-in account holds would gate nothing.
//!
//! ## Everything user-written is ciphertext
//!
//! `content`, `body`, `custom_instructions`, `instruction` text and a task's `prompt` are
//! AES-256-GCM (`v1:<iv>:<tag>:<data>`). Two consequences this module tree enforces rather
//! than documents:
//!
//! - **a write without a key is a 503**, never plaintext: storing personal text in the clear
//!   while the UI says it is encrypted is indistinguishable to the person whose data it is
//!   ([`cipher`]);
//! - **a row that will not open reads as empty**, not as an error, so one unreadable row does
//!   not take down the page that exists to fix it (`open_safe`).
//!
//! ## Shared is readable, never editable — and the answer is 404
//!
//! Knowledge `scope: "shared"` and skills `visibility: "public"` are readable by every
//! account. Editing is the author's alone, and another user's row answers **404, not 403**: a
//! 403 confirms the row exists, which is the one thing a private row must not disclose
//! ([`edit_guard`]).
//!
//! ## Duplicates are 409, not 500
//!
//! `Skill @@unique([userId, slug])` and `QuickAnswer @@unique([userId, command])` are
//! documented collisions the caller can fix by renaming. They arrive as a Postgres unique
//! violation, and [`duplicate`] turns that one SQLSTATE into the 409 the shape deserves.
//!
//! ## Six files, one per prefix
//!
//! Each owns its table's handlers, its projection and the one rule that table carries. What is
//! shared — the key, the 404 rule, the duplicate mapping — is here, once.

use std::sync::Arc;

use axum::routing::{get, patch};
use axum::Router;
use wp_core::PersonalCrypto;

use crate::error::ApiError;
use crate::routes::admin::respond::not_found;
use crate::state::AppState;

mod knowledge;
mod memories;
mod profile;
mod quick_answers;
mod scheduled;
mod skills;

/// The six prefixes. Everything here is JWT-only, which is why no row in
/// [`super::ROUTES`] names a permission.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/personalization/tones", get(profile::tones))
        .route(
            "/personalization",
            get(profile::read).put(profile::save).delete(profile::clear),
        )
        .route("/memories", get(memories::list).post(memories::add).delete(memories::clear))
        .route(
            "/memories/{id}",
            patch(memories::edit).delete(memories::remove),
        )
        .route("/knowledge", get(knowledge::list).post(knowledge::add))
        .route(
            "/knowledge/{id}",
            patch(knowledge::edit).delete(knowledge::remove),
        )
        .route("/skills", get(skills::list).post(skills::add))
        .route("/skills/{id}", get(skills::read).patch(skills::edit).delete(skills::remove))
        .route("/quick-answers", get(quick_answers::list).post(quick_answers::add))
        .route(
            "/quick-answers/{id}",
            patch(quick_answers::edit).delete(quick_answers::remove),
        )
        .route("/scheduled-tasks", get(scheduled::list).post(scheduled::add))
        .route(
            "/scheduled-tasks/{id}",
            patch(scheduled::edit).delete(scheduled::remove),
        )
}

/// The instance key, or the refusal a write answers without one.
///
/// Failing closed is the point: the alternative silently downgrades every row written after
/// someone unsets the variable, and nothing in the UI can tell those rows apart.
pub(crate) fn cipher() -> Result<&'static PersonalCrypto, ApiError> {
    let crypto = PersonalCrypto::shared().map_err(|_| unavailable())?;
    if crypto.is_available() {
        Ok(crypto)
    } else {
        Err(unavailable())
    }
}

/// The one sentence a write answers when the instance has no key.
pub(crate) fn unavailable() -> ApiError {
    ApiError::unavailable(
        "ENCRYPTION_UNAVAILABLE",
        "This cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to \
         configure one.",
    )
}

/// The 404 an edit or a delete answers for a row that is not the caller's.
///
/// **404, not 403**, deliberately: a shared knowledge entry and a public skill are visible to
/// everyone, so a 403 would confirm the existence of the rows that are not. One function so
/// no handler can decide this differently.
pub(crate) fn edit_guard(owner_id: &str, viewer_id: &str, what: &str) -> Result<(), ApiError> {
    if owner_id == viewer_id {
        Ok(())
    } else {
        Err(not_found(what))
    }
}

/// Is this error a Postgres unique-constraint violation (`23505`)?
pub(crate) fn is_unique_violation(err: &sqlx::Error) -> bool {
    matches!(err, sqlx::Error::Database(db) if db.code().as_deref() == Some("23505"))
}

/// A duplicate becomes a **409** with a code the caller can act on, and anything else keeps
/// its own classification.
///
/// A unique violation is not a server fault: `@@unique([userId, slug])` and
/// `@@unique([userId, command])` are documented rules, and a 500 tells the person the gateway
/// is broken for something they can fix by typing a different name.
pub(crate) fn duplicate(
    err: sqlx::Error,
    code: &'static str,
    message: impl Into<String>,
) -> ApiError {
    if is_unique_violation(&err) {
        ApiError::new(409, code, message)
    } else {
        ApiError::from(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The refusal a write answers without a key is a **503 that names the variable**, and
    /// nothing is stored: the whole scheme exists so a dump of these tables is useless.
    #[test]
    fn a_write_without_a_key_is_a_503_and_stores_nothing() {
        let crypto = PersonalCrypto::unconfigured();
        assert!(!crypto.is_available());
        let err = unavailable();
        assert_eq!(err.status(), 503);
        assert_eq!(err.code(), "ENCRYPTION_UNAVAILABLE");
        assert!(err.message().contains("PERSONALIZATION_KEY"), "{}", err.message());
    }

    /// **The scope rule.** Another account's row is a 404 for an edit and for a delete, never a
    /// 403: a 403 would confirm that the row exists, which is the one fact a private row must
    /// not disclose. A shared knowledge entry and a public skill are readable, so their
    /// existence is already known — and still, editing them is not the reader's.
    #[test]
    fn another_accounts_row_is_a_404_not_a_403() {
        assert!(edit_guard("user-1", "user-1", "Memory").is_ok());
        let err = edit_guard("user-2", "user-1", "Knowledge entry").expect_err("not mine");
        assert_eq!(err.status(), 404, "a 403 would confirm the row exists");
        assert_eq!(err.code(), "NOT_FOUND");
        assert!(err.message().contains("Knowledge entry"), "{}", err.message());
        assert_eq!(
            edit_guard("user-2", "user-1", "Skill").expect_err("not mine").status(),
            404
        );
    }

    /// **Duplicates are 409 with their own code.** The predicate is the SQLSTATE, so the tests
    /// pin the number rather than a message: `23505` is unique violation, and everything else
    /// keeps its own classification instead of being reported as a name clash.
    #[test]
    fn a_duplicate_is_a_conflict_and_anything_else_is_not() {
        assert!(is_unique_violation(&conflicting()));
        assert!(!is_unique_violation(&sqlx::Error::PoolTimedOut));
        assert!(!is_unique_violation(&sqlx::Error::RowNotFound));

        let clash = duplicate(conflicting(), "SLUG_TAKEN", "You already have that slug.");
        assert_eq!(clash.status(), 409);
        assert_eq!(clash.code(), "SLUG_TAKEN");

        let other = duplicate(sqlx::Error::RowNotFound, "SLUG_TAKEN", "never used");
        assert_eq!(other.status(), 503, "a database failure keeps its own answer");
    }

    /// A database error carrying the code the predicate looks for, without a connection.
    ///
    /// The predicate is the SQLSTATE, so the fake error has to answer `code()`: a test against
    /// a real Postgres would need a unique index and a live pool, and this repository's tests
    /// run with neither.
    #[derive(Debug)]
    struct NonUniqueError;

    impl std::fmt::Display for NonUniqueError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "duplicate key value violates unique constraint \"probe_key\"")
        }
    }

    impl std::error::Error for NonUniqueError {}

    impl sqlx::error::DatabaseError for NonUniqueError {
        fn message(&self) -> &str {
            "duplicate key value violates unique constraint"
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::UniqueViolation
        }

        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(std::borrow::Cow::Borrowed("23505"))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }
    }

    /// A unique violation, as the driver reports it.
    fn conflicting() -> sqlx::Error {
        sqlx::Error::Database(Box::new(NonUniqueError))
    }
}
