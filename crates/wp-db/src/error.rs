//! The crate's error type.
//!
//! One error type for the whole layer, because the alternative (a `sqlx::Error`
//! surfacing through the query API and being matched in three crates) makes the
//! `NotPortable` gap below look like a database failure. That distinction is the
//! point of this file: a query this port could not write is a **declared** hole
//! and must never be mistaken for a transient connection problem worth retrying.

/// Anything that can go wrong between a row and a typed value.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The database rejected the statement or the connection failed.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    /// A migration could not be applied: a changed checksum, a lock, or a broken DDL.
    ///
    /// Separate from [`Error::Database`] because sqlx wraps the underlying failure in its
    /// own type, and a checksum mismatch (an edited `0001_init.sql`) is an operator
    /// error rather than a transient one worth retrying.
    #[error("migration failed: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    /// A JSON column held something this crate cannot map to its declared type.
    ///
    /// Distinct from [`Error::Database`] on purpose: the statement succeeded and
    /// the bytes are intact, so retrying is pointless and the fix is data.
    #[error("json column does not match the mapped shape: {0}")]
    Json(#[from] serde_json::Error),
    /// A `provider` column held an id this build does not have an adapter for.
    ///
    /// Wrapped rather than flattened so `wp-adapters` can tell "the row names a
    /// provider this binary predates" from "the row is corrupt".
    #[error(transparent)]
    UnknownProvider(#[from] wp_types::UnknownProvider),
    /// A query that needs a business rule this crate cannot see.
    ///
    /// Returned instead of a guessed statement. A wrong query that compiles and
    /// returns plausible rows is worse than a named gap, because nothing about it
    /// looks broken.
    #[error("not portable: {why}")]
    NotPortable {
        /// Why the query was not written, in one sentence, naming the crate that
        /// owns the missing rule.
        why: &'static str,
    },
    /// A column value is not the shape its type requires.
    #[error("invalid {what}: {value}")]
    InvalidValue {
        /// Which column or input.
        what: &'static str,
        /// The offending value, as text. Never a credential: the digest path
        /// passes a length, and the other callers pass a column name.
        value: String,
    },
}

impl Error {
    /// A grouped body for [`Error::NotPortable`].
    #[must_use]
    pub const fn not_portable(why: &'static str) -> Self {
        Self::NotPortable { why }
    }

    /// True when this error means "this query was never written", as opposed to
    /// "the database said no".
    ///
    /// Callers use it to answer a 501 rather than a 500, and to keep such a path
    /// out of retry loops.
    #[must_use]
    pub const fn is_not_portable(&self) -> bool {
        matches!(self, Self::NotPortable { .. })
    }
}

/// The crate's result alias.
pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    /// A declared gap and a database failure must be tellable apart. Without
    /// this, `wp-api` cannot answer a 501 for an unwritten query and will retry a
    /// hole in the port as if it were a lost connection.
    #[test]
    fn a_not_portable_gap_is_not_a_database_failure() {
        let gap = Error::not_portable("the rule lives in wp-auth");
        assert!(gap.is_not_portable());
        assert!(!Error::Database(sqlx::Error::PoolClosed).is_not_portable());
        assert!(gap.to_string().contains("wp-auth"));
    }
}
