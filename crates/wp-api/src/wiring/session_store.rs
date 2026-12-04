//! `SessionStore` over `sessions`.
//!
//! Two methods, because `wp-auth` owns the policy and this file owns the SQL: which
//! cached answer means what, and when a `last_used_at` write is worth it
//! (`TOUCH_INTERVAL_MS`, five minutes), are decisions taken there.
//!
//! ## Not filtered by user, on purpose
//!
//! `find` takes only an id. A filtered read cannot tell "not yours" from "not
//! there", and the two must answer the same — so the ownership comparison happens
//! after the row is in hand, in `session_for_claim`, where it is one condition
//! beside the revoked flag rather than a second query.
//!
//! ## A failed read is "not usable", never an error
//!
//! The trait returns `Option`, so a database error has to become one of its two
//! values. `None` is the fail-closed choice: it refuses the request (one 401, one
//! sign-in) instead of accepting a token whose session nobody could check.

use sqlx::PgPool;
use wp_auth::session::{SessionSnapshot, SessionStore};
use wp_auth::BoxFuture;

/// One row, in the shape the snapshot wants.
///
/// `revoked` is computed in SQL so the timestamp never crosses the wire: a boolean is
/// the whole fact, and `last_used_at_ms` is already in the unit the touch throttle
/// compares in.
pub const FIND_SQL: &str = "\
SELECT id, user_id, (revoked_at IS NOT NULL) AS revoked, \
       (EXTRACT(EPOCH FROM last_used_at) * 1000)::BIGINT AS last_used_at_ms \
  FROM sessions \
 WHERE id = $1";

/// The touch. `last_used_at` is written at most every five minutes, and this
/// statement is the write.
pub const TOUCH_SQL: &str =
    "UPDATE sessions SET last_used_at = to_timestamp($2::BIGINT / 1000.0) WHERE id = $1";

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    user_id: String,
    revoked: bool,
    last_used_at_ms: Option<i64>,
}

/// The production session store.
#[derive(Clone)]
pub struct PgSessionStore {
    pool: PgPool,
}

impl PgSessionStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl SessionStore for PgSessionStore {
    fn find<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, Option<SessionSnapshot>> {
        Box::pin(async move {
            match sqlx::query_as::<_, Row>(FIND_SQL)
                .bind(session_id)
                .fetch_optional(&self.pool)
                .await
            {
                Ok(row) => row.map(|row| SessionSnapshot {
                    id: row.id,
                    user_id: row.user_id,
                    revoked: row.revoked,
                    last_used_at_ms: row.last_used_at_ms,
                }),
                Err(err) => {
                    // Value-free and id-free: a session id is a credential.
                    tracing::warn!(%err, "could not read a session row; refusing the token");
                    None
                }
            }
        })
    }

    fn touch<'a>(&'a self, session_id: &'a str, at_ms: i64) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            // Best effort by contract: a stale timestamp is the whole cost.
            if let Err(err) = sqlx::query(TOUCH_SQL)
                .bind(session_id)
                .bind(at_ms)
                .execute(&self.pool)
                .await
            {
                tracing::debug!(%err, "could not touch last_used_at");
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The statement must compute `revoked` in SQL and must not select the raw
    /// timestamp: the snapshot's field is a boolean and a millisecond count, and a
    /// `TIMESTAMP` bound into an `Option<i64>` would be a runtime decode failure the
    /// compiler cannot see.
    #[test]
    fn the_read_returns_exactly_the_snapshot_shape() {
        assert!(FIND_SQL.contains("(revoked_at IS NOT NULL) AS revoked"));
        assert!(FIND_SQL.contains("EPOCH"), "the timestamp is converted, not selected raw");
        assert!(!FIND_SQL.contains("SELECT *"), "a star would break on any column added");
        for column in ["id", "user_id", "revoked", "last_used_at_ms"] {
            assert!(FIND_SQL.contains(column), "{column} is missing");
        }
        assert_eq!(FIND_SQL.matches('$').count(), 1, "one bound parameter");
        assert!(TOUCH_SQL.contains("$2"), "the touch binds the timestamp too");
    }
}
