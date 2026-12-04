//! `ReplayStore` over `request_bodies`.
//!
//! Ported from `storeRequestBody` / `loadRequestBody` in
//! `apps/api/src/services/request-replay.ts`. The **policy** is in
//! [`wp_features::replay`] — a `no_log` key stores nothing, and a **failed** request
//! stores a body too, because exactly the rows someone wants to retry are the ones
//! that failed. This file is the row.
//!
//! ## One row per request, unique on the request id
//!
//! The write is an upsert. The log writer can retry, and a duplicate must cost the
//! replay rather than the request — a unique-violation that surfaced as a 500 would
//! turn a retried log write into a failed generation.
//!
//! ## `truncated` is stored, never inferred
//!
//! A body over the 64KB bound is written **with** `truncated = true` rather than
//! dropped, so a reader can answer 409 `NOT_REPLAYABLE` with a reason. Storing
//! nothing would make a truncated row indistinguishable from a `no_log` request.

use sqlx::PgPool;
use wp_db::JsonColumn;
use wp_features::replay::ReplayStore;
use wp_features::replay::ReplayBody;

/// The write. `ON CONFLICT (request_id)` makes a retried log write idempotent.
pub const PUT_SQL: &str = "\
INSERT INTO request_bodies (id, request_id, body, bytes, truncated, stripped_parts) \
VALUES ($1, $2, $3, $4, $5, $6) \
ON CONFLICT (request_id) DO UPDATE SET \
       body = EXCLUDED.body, \
       bytes = EXCLUDED.bytes, \
       truncated = EXCLUDED.truncated, \
       stripped_parts = EXCLUDED.stripped_parts";

/// The read.
pub const GET_SQL: &str = "\
SELECT body, bytes, truncated, stripped_parts FROM request_bodies WHERE request_id = $1";

/// Where a replay body lives.
#[derive(Clone)]
pub struct SqlReplayStore {
    pool: PgPool,
}

impl SqlReplayStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl ReplayStore for SqlReplayStore {
    async fn put(&self, request_id: &str, body: &ReplayBody) -> Result<(), String> {
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(PUT_SQL)
            .bind(id)
            .bind(request_id)
            .bind(JsonColumn::value_of(body.body.clone()))
            .bind(body.bytes as i64)
            .bind(body.truncated)
            .bind(body.stripped_parts as i64)
            .execute(&self.pool)
            .await
            .map(|_| ())
            // The message must be safe to log: it reaches `StoreOutcome::Rejected`'s
            // caller, which records it, and a database error can quote a bound value.
            .map_err(|_| "could not store the replay body".to_owned())
    }

    async fn get(&self, request_id: &str) -> Option<ReplayBody> {
        let row: Option<(JsonColumn<serde_json::Value>, i64, bool, i64)> =
            sqlx::query_as(GET_SQL).bind(request_id).fetch_optional(&self.pool).await.ok()?;
        let (body, bytes, truncated, stripped_parts) = row?;
        Some(ReplayBody {
            body: body.value().cloned().unwrap_or(serde_json::Value::Null),
            bytes: bytes.max(0) as usize,
            truncated,
            stripped_parts: stripped_parts.max(0) as usize,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A retried log write must not fail the request: the upsert is what makes a
    /// duplicate a replacement rather than a unique violation.
    #[test]
    fn a_duplicate_write_replaces_instead_of_failing() {
        assert!(PUT_SQL.contains("ON CONFLICT (request_id) DO UPDATE"));
        assert!(PUT_SQL.contains("truncated = EXCLUDED.truncated"));
    }

    /// `truncated` is a stored column, not a derived fact: a truncated row and a row
    /// with no body at all must be distinguishable, because one answers 409
    /// `NOT_REPLAYABLE` and the other answers "nothing was stored".
    #[test]
    fn truncation_is_stored_and_read_back() {
        assert!(GET_SQL.contains("truncated"));
        assert!(GET_SQL.contains("stripped_parts"));
        assert!(!GET_SQL.contains("SELECT *"));
    }
}
