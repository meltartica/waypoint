//! Session rows: one per sign-in, and the `sessionId` claim that ties a token pair
//! to one.
//!
//! Ported from `apps/api/src/services/sessions.ts`.
//!
//! A JWT is stateless, which is the point of it — and also why "where am I signed
//! in" has no answer without a row beside it. Three things depend on the row
//! existing: the Account page can name the browsers holding a live session;
//! `current` is a comparison of the caller's own `sessionId` claim rather than a
//! guess from the newest row; and **revoking a row actually ends that session**,
//! because verification checks `revokedAt`.
//!
//! ## What this module deliberately does not do
//!
//! It does not delete a row on revoke, and it does not revoke on a password change.
//! Both are `AGENTS.md` §7 decisions, and both are the same mistake in different
//! clothes: an action that *looks* like housekeeping and signs a device out.
//!
//! - Revoke sets `revoked_at`; the row stays, because "this browser was signed out
//!   on Tuesday" is the fact worth keeping and a deleted row cannot say it.
//! - The trim then deletes **revoked rows only**, newest fifty kept. Deleting a live
//!   one would sign a device out as a side effect of someone else logging in.
//! - A password change revokes nothing (see
//!   [`crate::password::PASSWORD_CHANGE_REVOKES_SESSIONS`]).
//!
//! ## The cache, and why a negative outlives the touch interval
//!
//! This is the one place the two directions of a cache are asymmetric on purpose. A
//! cached **positive** may skip both the read and the write while the row is too
//! fresh to touch. A cached **negative** is honoured even past the touch interval: a
//! false negative costs one failed request and a page reload, while re-reading the
//! database for a token the attacker knows is revoked hands them read amplification
//! against the instance. Only an explicit [`SessionCache::forget`] (a revoke in this
//! process) refreshes it.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::BoxFuture;

/// How stale `last_used_at` is allowed to be before it is written again.
///
/// A busy agent makes hundreds of authenticated calls a minute, and a write per call
/// turns this table into a write amplifier for a value that only needs to be roughly
/// right. The same interval bounds how long a cached positive is trusted.
pub const TOUCH_INTERVAL_MS: i64 = 5 * 60_000;

/// How many revoked rows a user keeps. The list shows fifty, and a user with a
/// hundred sign-ins is not auditing the ninety-first.
pub const MAX_TRIMMED_ROWS: usize = 50;

/// The columns of one `sessions` row that this crate decides with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSnapshot {
    /// Row id, carried as the `sessionId` claim.
    pub id: String,
    /// Owning user. The claim names a user too, and the two must agree.
    pub user_id: String,
    /// Non-null once revoked.
    pub revoked: bool,
    /// Last presentation, Unix milliseconds, for the touch throttle.
    pub last_used_at_ms: Option<i64>,
}

/// The row store, implemented by the wiring crate over `wp_db`.
///
/// Two methods rather than one `verify` method so the *policy* (what a cached
/// answer means, when to touch) stays in this crate and the SQL stays out of it.
pub trait SessionStore: Send + Sync {
    /// One row by id, or `None`. Not filtered by user: the caller checks ownership,
    /// because a filtered read cannot tell "not yours" from "not there" and the two
    /// must answer the same.
    fn find<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, Option<SessionSnapshot>>;

    /// Record a presentation. Best effort: a failed touch is a stale timestamp.
    fn touch<'a>(&'a self, session_id: &'a str, at_ms: i64) -> BoxFuture<'a, ()>;
}

/// One cache entry: when it was learned, and whether the row was usable then.
#[derive(Debug, Clone, Copy)]
struct Entry {
    at_ms: i64,
    valid: bool,
}

/// What the cache knows about a session id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheVerdict {
    /// Usable, learned recently enough to skip the read.
    Valid,
    /// Revoked or unknown. Honoured until something forgets it.
    Revoked,
    /// Nothing known: the caller must read the row.
    Miss,
}

/// In-process memory of what has already been decided.
///
/// A cache, not state: losing it (a restart, another replica) costs one extra read
/// and one extra write, never a wrong answer. `Mutex` rather than `RefCell` so the
/// type is `Sync` and a `&SessionCache` can be held across an `.await` in a `Send`
/// future.
#[derive(Debug, Default)]
pub struct SessionCache {
    seen: Mutex<HashMap<String, Entry>>,
}

impl SessionCache {
    /// An empty cache.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// What is known about `session_id`.
    #[must_use]
    pub fn lookup(&self, session_id: &str) -> CacheVerdict {
        let seen = self.lock();
        match seen.get(session_id) {
            Some(entry) if !entry.valid => CacheVerdict::Revoked,
            Some(_) => CacheVerdict::Valid,
            None => CacheVerdict::Miss,
        }
    }

    /// When a positive entry was learned, so the caller can age it. `None` for a
    /// negative or an unknown id.
    #[must_use]
    pub fn trusted_at(&self, session_id: &str) -> Option<i64> {
        self.lock()
            .get(session_id)
            .filter(|entry| entry.valid)
            .map(|entry| entry.at_ms)
    }

    /// Stop honouring a session immediately, in this process.
    ///
    /// Called by the revoke path so the next request that presents the token reads
    /// `revoked_at` from the database instead of a cached positive.
    pub fn forget(&self, session_id: &str, now_ms: i64) {
        self.remember(session_id, now_ms, false);
    }

    /// Record what a read decided.
    pub fn remember(&self, session_id: &str, now_ms: i64, valid: bool) {
        let mut seen = self.lock();
        // A negative is never upgraded by a later positive without a `forget`: the
        // revoke path is the only thing that may change its mind, and it writes.
        seen.insert(session_id.to_owned(), Entry { at_ms: now_ms, valid });
    }

    /// Forget every entry, for a test or a full cache flush.
    pub fn clear(&self) {
        self.lock().clear();
    }

    /// Take the lock, ignoring poisoning: a panicked writer leaves a cache that is
    /// still a cache, and propagating that panic would fail a request for no reason.
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.seen.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

/// Resolve the session a token's `sessionId` claim refers to.
///
/// Returns the id when it exists, belongs to `user_id`, and is not revoked; `None`
/// otherwise. A token minted before session rows existed has no claim, and `None` is
/// the honest answer for it: nothing was written down, so it can neither be listed
/// nor revoked.
pub async fn session_for_claim(
    cache: &SessionCache,
    store: &dyn SessionStore,
    user_id: &str,
    session_id: Option<&str>,
    now_ms: i64,
) -> Option<String> {
    let session_id = session_id?;
    match cache.lookup(session_id) {
        // A negative is honoured past the touch interval on purpose: see the module
        // docs. This is the branch that costs one request instead of a read.
        CacheVerdict::Revoked => return None,
        CacheVerdict::Valid => {
            if cache
                .trusted_at(session_id)
                .is_some_and(|at| now_ms.saturating_sub(at) < TOUCH_INTERVAL_MS)
            {
                return Some(session_id.to_owned());
            }
        }
        CacheVerdict::Miss => {}
    }

    let row = store.find(session_id).await;
    let usable = row
        .as_ref()
        .is_some_and(|row| !row.revoked && row.user_id == user_id);
    cache.remember(session_id, now_ms, usable);
    if !usable {
        return None;
    }

    let last_used = row.and_then(|row| row.last_used_at_ms);
    if should_touch(last_used, now_ms) {
        store.touch(session_id, now_ms).await;
    }
    Some(session_id.to_owned())
}

/// Whether `last_used_at` is old enough to rewrite.
#[must_use]
pub fn should_touch(last_used_at_ms: Option<i64>, now_ms: i64) -> bool {
    match last_used_at_ms {
        None => true,
        Some(last) => now_ms.saturating_sub(last) > TOUCH_INTERVAL_MS,
    }
}

/// The three columns a revoke conditions on.
///
/// `revoked_at_is_null` is the load-bearing part: the id travels as a JWT claim, so a
/// plain update by id lets anyone holding an id revoke someone else's session, and a
/// second revoke would rewrite the timestamp of a row that already says "signed out".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevokeTarget<'a> {
    /// The session id from the path.
    pub id: &'a str,
    /// The caller's own id, from their verified token.
    pub user_id: &'a str,
    /// Whether the statement additionally requires `revoked_at IS NULL`.
    pub revoked_at_is_null: bool,
}

/// The conditions a revoke statement must carry.
#[must_use]
pub const fn revoke_target<'a>(id: &'a str, user_id: &'a str) -> RevokeTarget<'a> {
    RevokeTarget { id, user_id, revoked_at_is_null: true }
}

/// What a revoke did, from the caller's point of view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevokeOutcome {
    /// The row was live and ours: it is now revoked.
    Revoked,
    /// Not found, not ours, or already revoked — all the same answer.
    NotFound,
}

/// Decide a single revoke.
///
/// One answer for three conditions on purpose: a differing 403 would confirm that a
/// session id exists and belongs to someone.
#[must_use]
pub fn revoke_outcome(row: Option<&SessionSnapshot>, actor_user_id: &str) -> RevokeOutcome {
    match row {
        Some(row) if row.user_id == actor_user_id && !row.revoked => RevokeOutcome::Revoked,
        _ => RevokeOutcome::NotFound,
    }
}

/// The row after a revoke: **the same row**, now marked.
///
/// Returned rather than a delete so "revoke does not delete" is a value a test can
/// check, not a comment.
#[must_use]
pub fn revoked_row(row: &SessionSnapshot) -> SessionSnapshot {
    SessionSnapshot { revoked: true, ..row.clone() }
}

/// Which rows `DELETE /account/sessions` may touch.
///
/// The caller's own row is excluded: "sign out everywhere" that also signs out the
/// browser it was issued from cannot be told apart from a broken login.
#[must_use]
pub fn revoke_all_plan<'a>(
    rows: &'a [SessionSnapshot],
    caller_session_id: Option<&str>,
) -> Vec<&'a str> {
    rows.iter()
        .filter(|row| !row.revoked && Some(row.id.as_str()) != caller_session_id)
        .map(|row| row.id.as_str())
        .collect()
}

/// Which of a user's **revoked** rows the trim deletes.
///
/// Input is newest first and must already be filtered to revoked rows, which is what
/// the statement's `revokedAt: { not: null }` does. Everything past the newest
/// [`MAX_TRIMMED_ROWS`] is deleted; a live row can never appear here, so a login
/// cannot sign another device out.
#[must_use]
pub fn trim_plan(revoked_newest_first: &[SessionSnapshot]) -> Vec<String> {
    revoked_newest_first
        .iter()
        .filter(|row| row.revoked)
        .skip(MAX_TRIMMED_ROWS)
        .map(|row| row.id.clone())
        .collect()
}

#[cfg(test)]
mod tests;
