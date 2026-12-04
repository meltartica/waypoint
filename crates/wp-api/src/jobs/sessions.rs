//! The session retention sweep, with finding R1 fixed rather than ported.
//!
//! ## What the TypeScript did, and why it was wrong
//!
//! `sweepSessions()` deleted `WHERE createdAt < cutoff` and never looked at
//! `revokedAt`. A session created 100 days ago and used this morning was therefore
//! deleted by a sweep whose stated purpose is removing *expired* rows — signing a device
//! out as a side effect of housekeeping. `docs/rust-port-findings.md` records it as R1.
//!
//! ## The three deletions here
//!
//! 1. **Revoked, past retention** — the row exists only as history, and retention is how
//!    long history is kept.
//! 2. **Never revoked, with no live token** — deleted only once
//!    `COALESCE(last_used_at, created_at)` is older than **the longer** of
//!    `auth.sessionRetention` and `auth.refreshTokenTtl`. That is not a heuristic: every
//!    token minted from the row carries an `exp` at most one refresh lifetime past its
//!    last use, so past that instant no presentation of the row can authenticate
//!    anything, and deleting it cannot sign anybody out. (`verifyToken` reads the row on
//!    every request, so a row that is still the only proof of a live token must stay.)
//! 3. **The revoked tail** — the newest [`REVOKED_KEPT`] revoked rows **per user** are
//!    kept so the sessions page can still show what was revoked and when. A global cap
//!    would let one busy user evict every other user's history.
//!
//! ## Retention `0` means keep everything
//!
//! The registry documents `0` as "keep all", so the sweep returns early rather than
//! computing a cutoff at the beginning of time.

use chrono::NaiveDateTime;
use sqlx::PgPool;

use crate::state::AppState;

/// `auth.sessionRetention`.
pub const SETTING_RETENTION: &str = "auth.sessionRetention";
/// `auth.refreshTokenTtl`.
pub const SETTING_REFRESH: &str = "auth.refreshTokenTtl";

/// The registry's default for `auth.sessionRetention`: 90 days.
pub const DEFAULT_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// The registry's default for `auth.refreshTokenTtl`: 7 days.
pub const DEFAULT_REFRESH_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// How many revoked rows per user are kept as history.
pub const REVOKED_KEPT: i64 = 50;

const REVOKED_SQL: &str =
    "DELETE FROM sessions WHERE revoked_at IS NOT NULL AND created_at < $1";
const DEAD_SQL: &str = "DELETE FROM sessions WHERE revoked_at IS NULL \
     AND COALESCE(last_used_at, created_at) < $1";
const TRIM_SQL: &str = "DELETE FROM sessions s WHERE s.revoked_at IS NOT NULL AND ( \
     SELECT COUNT(*) FROM sessions t WHERE t.user_id = s.user_id \
     AND t.revoked_at IS NOT NULL AND t.revoked_at > s.revoked_at) >= $1";

/// The two cutoffs one run uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cutoffs {
    /// Rows revoked before this are history that has aged out.
    pub revoked_before: NaiveDateTime,
    /// Rows never revoked and unused before this cannot authenticate anything.
    pub dead_before: NaiveDateTime,
}

/// Compute the cutoffs from the two lifetimes.
///
/// The live cutoff uses `max(retention, refresh)` and not the retention alone: a
/// refresh-token lifetime longer than the retention window (an operator may set 30 days
/// and 90 days the other way round) would otherwise delete a row whose token can still be
/// presented.
pub fn cutoffs(retention_ms: i64, refresh_ms: i64, now: NaiveDateTime) -> Cutoffs {
    let retention = retention_ms.max(0);
    let live = retention.max(refresh_ms.max(0));
    Cutoffs {
        revoked_before: now - chrono::Duration::milliseconds(retention),
        dead_before: now - chrono::Duration::milliseconds(live),
    }
}

/// What one run deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Sweep {
    /// Revoked rows past retention.
    pub revoked: u64,
    /// Never-revoked rows whose tokens are all provably expired.
    pub dead: u64,
    /// Revoked rows beyond the per-user history cap.
    pub trimmed: u64,
}

impl Sweep {
    /// Rows deleted in total.
    pub const fn total(&self) -> u64 {
        self.revoked + self.dead + self.trimmed
    }
}

/// One sweep, over the state's own settings and pool.
pub async fn tick(state: &AppState) -> Sweep {
    let retention = state
        .settings()
        .millis(SETTING_RETENTION)
        .map(|ms| ms as i64)
        .unwrap_or(DEFAULT_RETENTION_MS);
    if retention <= 0 {
        // "Keep all", by instruction. Logged by the caller as three zeroes, which is the
        // honest report: nothing was deleted because nothing was allowed to be.
        return Sweep::default();
    }
    let refresh = state
        .settings()
        .millis(SETTING_REFRESH)
        .map(|ms| ms as i64)
        .unwrap_or(DEFAULT_REFRESH_MS);
    let cutoffs = cutoffs(retention, refresh, super::now(state));
    run(&state.infra.pool, cutoffs, REVOKED_KEPT).await
}

/// One sweep over `pool`, with explicit cutoffs — the testable half.
pub async fn run(pool: &PgPool, cutoffs: Cutoffs, kept: i64) -> Sweep {
    Sweep {
        revoked: delete_at(pool, REVOKED_SQL, cutoffs.revoked_before).await,
        dead: delete_at(pool, DEAD_SQL, cutoffs.dead_before).await,
        trimmed: delete_count(pool, TRIM_SQL, kept.max(0)).await,
    }
}

/// Run one delete, answering `0` and logging on failure.
///
/// A sweep that propagated its error would take down the loop for the rest of the
/// process's life; a sweep that reported a failure as a count would silently claim rows.
async fn delete_at(pool: &PgPool, sql: &str, before: NaiveDateTime) -> u64 {
    match sqlx::query(sql).bind(before).execute(pool).await {
        Ok(done) => done.rows_affected(),
        Err(err) => {
            tracing::warn!(error = %err, sql, "a session sweep statement failed");
            0
        }
    }
}

/// The same, for a statement whose argument is a count.
async fn delete_count(pool: &PgPool, sql: &str, kept: i64) -> u64 {
    match sqlx::query(sql).bind(kept).execute(pool).await {
        Ok(done) => done.rows_affected(),
        Err(err) => {
            tracing::warn!(error = %err, sql, "the revoked-session trim failed");
            0
        }
    }
}

#[cfg(test)]
mod tests;
