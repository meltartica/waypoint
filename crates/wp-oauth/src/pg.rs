//! [`SignInStore`] over `codex_sign_ins`.
//!
//! The table is declared in `prisma/schema.prisma` as `CodexSignIn` even though only this crate
//! writes it. That is not tidiness: `prisma db push` **drops tables the schema does not know
//! about**, so a table created by this crate alone would disappear on the next container start
//! of the TypeScript stack, and the sign-in would fail with a missing relation on a deployment
//! that had been working.
//!
//! ## The claim is a conditional update
//!
//! `claim` is one `UPDATE … WHERE state = $1 AND status = 'pending' AND started_ms > $2
//! RETURNING *`. Two browser deliveries of the same callback (a refresh, a prefetch, an
//! operator's second tab) therefore produce exactly one exchange: the second finds no pending
//! row and answers nothing. A `SELECT` followed by an `UPDATE` would let both read `pending`
//! and both spend the code, and an authorization code is single-use at the provider — the
//! second exchange would fail *after* the first account was created.

use futures::future::BoxFuture;
use sqlx::PgPool;

use crate::pending::{SignIn, SignInStatus, SignInStore, SIGN_IN_TTL_MS};

/// Record a started sign-in.
pub const PUT_SQL: &str = "\
INSERT INTO codex_sign_ins (id, state, user_id, verifier, redirect_uri, started_ms, status) \
VALUES ($1, $2, $3, $4, $5, $6, 'pending') \
ON CONFLICT (state) DO UPDATE SET \
       user_id = EXCLUDED.user_id, \
       verifier = EXCLUDED.verifier, \
       redirect_uri = EXCLUDED.redirect_uri, \
       started_ms = EXCLUDED.started_ms, \
       status = 'pending', \
       code = NULL, \
       error = NULL";

/// Claim a pending sign-in by its `state`, recording the code.
pub const CLAIM_SQL: &str = "\
UPDATE codex_sign_ins SET status = 'complete', code = $2, completed_ms = $3 \
WHERE state = $1 AND status = 'pending' AND started_ms > $4 \
RETURNING state, user_id, verifier, redirect_uri, started_ms, status, code, error";

/// Record a refusal.
pub const FAIL_SQL: &str = "\
UPDATE codex_sign_ins SET status = 'failed', error = $2, completed_ms = $3 \
WHERE state = $1 AND status = 'pending'";

/// The most recent live sign-in for one user.
pub const LATEST_SQL: &str = "\
SELECT state, user_id, verifier, redirect_uri, started_ms, status, code, error \
FROM codex_sign_ins WHERE user_id = $1 AND started_ms > $2 \
ORDER BY started_ms DESC LIMIT 1";

/// Remove one row.
pub const CLEAR_SQL: &str = "DELETE FROM codex_sign_ins WHERE state = $1";

/// The row shape, in column order.
type Row = (String, String, String, String, i64, String, Option<String>, Option<String>);

/// Where a pending Codex sign-in lives.
#[derive(Debug, Clone)]
pub struct PgSignInStore {
    pool: PgPool,
}

impl PgSignInStore {
    /// Build it over an existing pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

/// Map a stored status string back to the enum.
///
/// An unknown value reads as **expired**, not pending: a status this build does not know is one
/// it must not complete a sign-in on, and `expired` is the reading that stops the flow rather
/// than resuming it.
fn status_of(raw: &str) -> SignInStatus {
    match raw {
        "complete" => SignInStatus::Complete,
        "failed" => SignInStatus::Failed,
        "pending" => SignInStatus::Pending,
        _ => SignInStatus::Expired,
    }
}

fn row_to_sign_in(row: Row) -> SignIn {
    let (state, user_id, verifier, redirect_uri, started_ms, status, code, error) = row;
    SignIn {
        state,
        user_id,
        verifier,
        redirect_uri,
        started_ms,
        status: status_of(&status),
        code,
        error,
    }
}

impl SignInStore for PgSignInStore {
    fn put<'a>(&'a self, sign_in: &'a SignIn) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            sqlx::query(PUT_SQL)
                .bind(uuid::Uuid::new_v4().to_string())
                .bind(&sign_in.state)
                .bind(&sign_in.user_id)
                .bind(&sign_in.verifier)
                .bind(&sign_in.redirect_uri)
                .bind(sign_in.started_ms)
                .execute(&self.pool)
                .await
                .map(|_| ())
                // The message is safe to log and answer: it names no bound value, and a database
                // error can quote one.
                .map_err(|_| "could not record the sign-in".to_owned())
        })
    }

    fn claim<'a>(&'a self, state: &'a str, code: &'a str, now_ms: i64) -> BoxFuture<'a, Option<SignIn>> {
        Box::pin(async move {
            let cutoff = now_ms.saturating_sub(SIGN_IN_TTL_MS);
            let row: Option<Row> = sqlx::query_as(CLAIM_SQL)
                .bind(state)
                .bind(code)
                .bind(now_ms)
                .bind(cutoff)
                .fetch_optional(&self.pool)
                .await
                .ok()?;
            row.map(row_to_sign_in)
        })
    }

    fn fail<'a>(&'a self, state: &'a str, error: &'a str, now_ms: i64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            sqlx::query(FAIL_SQL)
                .bind(state)
                .bind(error)
                .bind(now_ms)
                .execute(&self.pool)
                .await
                .map(|done| done.rows_affected() > 0)
                .unwrap_or(false)
        })
    }

    fn latest_for<'a>(&'a self, user_id: &'a str, now_ms: i64) -> BoxFuture<'a, Option<SignIn>> {
        Box::pin(async move {
            let cutoff = now_ms.saturating_sub(SIGN_IN_TTL_MS);
            let row: Option<Row> = sqlx::query_as(LATEST_SQL)
                .bind(user_id)
                .bind(cutoff)
                .fetch_optional(&self.pool)
                .await
                .ok()?;
            row.map(row_to_sign_in)
        })
    }

    fn clear<'a>(&'a self, state: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            sqlx::query(CLEAR_SQL)
                .bind(state)
                .execute(&self.pool)
                .await
                .map(|done| done.rows_affected() > 0)
                .unwrap_or(false)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The claim must be conditional in **one** statement: two deliveries of one callback have
    /// to produce one exchange, and an authorization code is single-use upstream.
    #[test]
    fn the_claim_is_a_conditional_update() {
        assert!(CLAIM_SQL.starts_with("UPDATE codex_sign_ins"));
        assert!(CLAIM_SQL.contains("AND status = 'pending'"));
        assert!(CLAIM_SQL.contains("RETURNING"));
        assert!(!CLAIM_SQL.contains("SELECT"));
    }

    /// The freshness bound is applied by the database, so an expired `state` cannot be claimed
    /// even by a request that arrives before any sweeper has run.
    #[test]
    fn the_claim_refuses_a_stale_state() {
        assert!(CLAIM_SQL.contains("started_ms > $4"));
        assert!(PUT_SQL.contains("ON CONFLICT (state)"));
    }

    /// Restarting a flow must clear the previous attempt's code and refusal, or a `put` over an
    /// old row would produce a `complete` row with a stale code.
    #[test]
    fn restarting_clears_the_previous_result() {
        assert!(PUT_SQL.contains("code = NULL"));
        assert!(PUT_SQL.contains("error = NULL"));
        assert!(PUT_SQL.contains("status = 'pending'"));
    }

    /// An unknown status never reads as `pending`: this build would otherwise complete on a
    /// value it does not understand, so it stops the flow instead.
    #[test]
    fn an_unknown_status_is_not_pending() {
        assert_eq!(status_of("pending"), SignInStatus::Pending);
        assert_eq!(status_of("complete"), SignInStatus::Complete);
        assert_eq!(status_of("something-new"), SignInStatus::Expired);
        assert_eq!(status_of("expired"), SignInStatus::Expired);
        assert_eq!(status_of("failed"), SignInStatus::Failed);
    }
}
