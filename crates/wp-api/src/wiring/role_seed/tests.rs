//! Tests for the role seed executor.
//!
//! The decisions live in `wp_auth::seed` and are tested there; what is tested here is
//! the part a database cannot be asked about in a suite that needs no Postgres: that
//! every statement is a no-op on a second run, and that the report the log prints
//! distinguishes a first boot from a fifth.

use super::*;

/// A second boot must write nothing at all. Both statements carry the guard, and
/// without one of them a restart would be three writes and a `created: 3` in the log
/// that an operator would read as "it seeded again".
#[test]
fn both_statements_are_written_so_a_second_boot_changes_no_rows() {
    assert!(CREATE_ROLE.contains("ON CONFLICT (name) DO NOTHING"));
    assert!(MARK_SYSTEM.contains("AND NOT system"));
}

/// The create must set the flag the delete guard reads. A seeded role that is not
/// `system` can be deleted, and deleting the role that carries the wildcard leaves an
/// instance with no way to administer roles.
#[test]
fn a_created_role_is_a_system_role() {
    assert!(CREATE_ROLE.contains("system"));
    assert!(CREATE_ROLE.contains("TRUE, NOW(), NOW()"));
}

/// `was_noop` is what the boot log branches on, so it has to mean exactly "no rows
/// written" rather than "no error".
#[test]
fn a_report_of_no_writes_is_a_noop_and_any_write_is_not() {
    assert!(SeedReport { created: 0, marked: 0 }.was_noop());
    assert!(!SeedReport { created: 3, marked: 0 }.was_noop());
    assert!(!SeedReport { created: 0, marked: 1 }.was_noop());
}

/// An unreachable database is an `Err`, never an empty success: `Ok(Default)` here
/// would report a seeded instance on a host whose `roles` table was never touched,
/// and the failure would appear later as a foreign-key 500 on first registration.
///
/// `#[tokio::test]` and not a hand-built runtime: `connect_lazy` registers a background
/// task, so creating the pool outside a Tokio context panics with "this functionality
/// requires a Tokio context" rather than reaching the statement at all.
#[tokio::test]
async fn an_unreachable_database_is_an_error_not_an_empty_report() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_millis(200))
        .connect_lazy("postgres://nobody@127.0.0.1:1/nothing")
        .expect("a lazy pool needs no server");
    let outcome = seed(&pool).await;
    assert!(outcome.is_err());
}
