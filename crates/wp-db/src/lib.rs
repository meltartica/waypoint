//! `wp-db`: the sqlx layer that replaces Prisma Client.
//!
//! ## The contract this crate signs
//!
//! Prisma gave the TypeScript backend three things implicitly, and each one is now an
//! explicit decision here:
//!
//! | Prisma gave | This crate gives |
//! |---|---|
//! | a generated client whose types came from `schema.prisma` | one row struct per table, mirroring the columns, with `sqlx::FromRow` |
//! | `DbNull` / `JsonNull` as distinct values on a `Json?` column | [`JsonColumn`], a three-state type, used for **every** JSON column |
//! | `db push` / `migrate` diffing the schema against the database | one hand-written `migrations/0001_init.sql` and `sqlx::migrate!` |
//! | a camelCase column silently matching a camelCase field | `#[sqlx(rename = ...)]`, plus the quoted identifier in every raw statement |
//!
//! `prisma/schema.prisma` stays the **single source of truth for the data model**. This
//! crate is a projection of it: no column exists here that the schema does not declare,
//! and the DDL in `migrations/` is generated from it by hand exactly once. Changing the
//! schema means changing the DDL and the row struct together; there is no generator to
//! do it, which is a cost this port accepts in exchange for the two traps below being
//! fixable in Rust instead of documented in a comment.
//!
//! ## The two column traps, and where they are handled
//!
//! - **`model_prices."syncedAt"` and `requests."timestamp"`** are the only columns the
//!   schema names without `@map` that Postgres can get wrong (AGENTS.md §11 trap 8). A
//!   raw statement must quote them, and [`models::price::SYNCED_AT`] plus the quoted
//!   form inside [`queries::request_log::INSERT_SQL`] are the single definitions. Tests
//!   assert the quotes are present, because the compiler cannot see inside a SQL string.
//! - **A nullable `Json` column is [`JsonColumn`], never `Option<T>`** (trap 11). The
//!   obvious `Option` mapping collapses "cleared" and "never set", and the reader that
//!   cannot tell them apart leaves a spend cap in force. Three states, three variants, a
//!   round-trip test, and `is_absent`/`is_json_null` as the only ways to ask which empty
//!   one it was.
//!
//! Two further facts are encoded rather than commented:
//!
//! - `GatewayKey.key_hash` is a **SHA-256 hex digest**, not the bcrypt hash the schema
//!   comment still claims: [`models::gateway_key::is_sha256_hex`] is the guard, and
//!   [`queries::gateway_key::validate_digest`] refuses a prefix before it reaches the
//!   database.
//! - `Request.gateway_key_id` is a **soft reference with no foreign key**, so deleting a
//!   key does not rewrite history. The DDL declares no constraint for it, and a test
//!   asserts that absence — a cascade added later would quietly delete usage rows.
//!
//! ## What this crate is not
//!
//! It is not a repository layer. There is no generic `insert`/`update` for 30 tables:
//! that is how a data-access crate becomes a framework, and Prisma's generated client was
//! not one either. Row types plus a small set of named hot-path queries is the whole
//! surface, and the three queries this port could not write return
//! [`Error::NotPortable`] with the reason rather than a guess.
//!
//! Nothing here connects during `cargo test`: the pool is built lazily
//! ([`pool::build`]), migrations are embedded at compile time, and every test is a pure
//! assertion on SQL text, a type round-trip, or a mapping between a row and a domain
//! value.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod allow_list;
pub mod error;
pub mod migrations;
pub mod models;
pub mod pool;
pub mod queries;
pub mod types;

pub use allow_list::AllOrList;
pub use error::{Error, Result};
pub use pool::{build, connect_options, migrate, ping, PoolMode, PoolSettings, StatementCache};
pub use types::{JsonColumn, UnixSeconds};

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-db";

/// The number of tables `migrations/0001_init.sql` creates.
///
/// Exposed as a constant so a test can compare it against the DDL text and against
/// `prisma/schema.prisma`'s model count without a database. A migration that lost a
/// table is a bug no other test can see.
pub const TABLE_COUNT: usize = 30;

/// The number of `CREATE INDEX` statements in the init migration.
///
/// Composed of the schema's 33 `@@index` declarations and its 17 unique constraints.
/// Indexes are correctness-of-performance: a missing one shows up as a slow query months
/// later and in no test at all, which is why the count is asserted rather than trusted.
pub const INDEX_COUNT: usize = 50;

/// Fixtures shared by this crate's unit tests.
///
/// Compiled only for tests, and never re-exported: the point is that the ~30 row
/// fixtures compare against **one** instant. They used to each spell
/// `NaiveDateTime::UNIX_EPOCH`, which chrono deprecated — one definition means a
/// future deprecation has one place to be fixed instead of thirty.
#[cfg(test)]
pub(crate) mod test_support {
    use chrono::{TimeZone, Utc};

    /// The Unix epoch as a `NaiveDateTime`, which is what a `TIMESTAMP(3)` column holds.
    pub(crate) fn epoch() -> chrono::NaiveDateTime {
        Utc.timestamp_opt(0, 0)
            .single()
            .expect("the Unix epoch is a valid instant")
            .naive_utc()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The init migration is the DDL for the whole schema, and it is reachable from the
    /// crate root so a consumer can assert on its text without touching a database.
    #[test]
    fn the_init_migration_is_reachable_as_text() {
        let ddl = migrations::INIT_SQL;
        assert!(ddl.contains("CREATE TABLE"), "the migration must be the DDL, not a note");
        assert_eq!(ddl.matches("CREATE TABLE ").count(), TABLE_COUNT);
        assert_eq!(
            ddl.matches("CREATE INDEX ").count() + ddl.matches("CREATE UNIQUE INDEX ").count(),
            INDEX_COUNT
        );
        assert_eq!(migrations::TABLES.len(), TABLE_COUNT);
    }
}
