//! Session rows, the cache asymmetry and the trim, tested without a database.

use super::*;
use crate::test_support::block_on;
use std::sync::atomic::{AtomicUsize, Ordering};

fn row(id: &str, user: &str, revoked: bool, last_used: Option<i64>) -> SessionSnapshot {
    SessionSnapshot {
        id: id.into(),
        user_id: user.into(),
        revoked,
        last_used_at_ms: last_used,
    }
}

#[derive(Default)]
struct FakeStore {
    rows: Mutex<HashMap<String, SessionSnapshot>>,
    finds: AtomicUsize,
    touches: Mutex<Vec<(String, i64)>>,
}

impl FakeStore {
    fn with(rows: Vec<SessionSnapshot>) -> Self {
        let store = Self::default();
        {
            let mut guard = store.rows.lock().expect("fresh mutex");
            for row in rows {
                guard.insert(row.id.clone(), row);
            }
        }
        store
    }

    fn find_count(&self) -> usize {
        self.finds.load(Ordering::SeqCst)
    }

    fn touch_count(&self) -> usize {
        self.touches.lock().expect("mutex").len()
    }
}

impl SessionStore for FakeStore {
    fn find<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, Option<SessionSnapshot>> {
        Box::pin(async move {
            self.finds.fetch_add(1, Ordering::SeqCst);
            self.rows.lock().expect("mutex").get(session_id).cloned()
        })
    }

    fn touch<'a>(&'a self, session_id: &'a str, at_ms: i64) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.touches
                .lock()
                .expect("mutex")
                .push((session_id.to_owned(), at_ms));
        })
    }
}

/// The invariant: a revoked session must not renew or authenticate, and the row
/// must still exist afterwards — that is what makes "was this browser signed
/// out" answerable later.
#[test]
fn a_revoked_session_is_useless_and_its_row_survives() {
    let live = row("s1", "u1", false, None);
    assert_eq!(revoke_outcome(Some(&live), "u1"), RevokeOutcome::Revoked);
    let marked = revoked_row(&live);
    assert!(marked.revoked);
    assert_eq!(marked.id, live.id, "revoke keeps the row");
    assert_eq!(marked.user_id, live.user_id);
    // A revoked row is not revocable again, and not worth another statement.
    assert_eq!(revoke_outcome(Some(&marked), "u1"), RevokeOutcome::NotFound);
    // Someone else's row answers the same as a missing one.
    assert_eq!(revoke_outcome(Some(&live), "u2"), RevokeOutcome::NotFound);
    assert_eq!(revoke_outcome(None, "u1"), RevokeOutcome::NotFound);
    // And the revoke statement carries all three conditions.
    assert!(revoke_target("s1", "u1").revoked_at_is_null);
}

/// The invariant, second half: a cached negative is honoured **past** the touch
/// interval, so a leaked revoked token cannot read the database per request.
#[test]
fn a_cached_negative_is_honoured_past_the_touch_interval() {
    let store = FakeStore::with(vec![row("s1", "u1", true, None)]);
    let cache = SessionCache::new();
    let start = 1_000_000;

    assert_eq!(block_on(session_for_claim(&cache, &store, "u1", Some("s1"), start)), None);
    assert_eq!(store.find_count(), 1, "one read decides it");

    // Long after the interval: still no read, still no.
    let much_later = start + TOUCH_INTERVAL_MS * 10;
    assert_eq!(block_on(session_for_claim(&cache, &store, "u1", Some("s1"), much_later)), None);
    assert_eq!(store.find_count(), 1, "a negative must not be re-read");
    assert_eq!(cache.lookup("s1"), CacheVerdict::Revoked);

    // Only an explicit forget makes it read again.
    cache.clear();
    let _ = block_on(session_for_claim(&cache, &store, "u1", Some("s1"), much_later));
    assert_eq!(store.find_count(), 2);
}

/// A cached positive inside the interval costs neither a read nor a write; past
/// it, the read happens and the timestamp is refreshed.
#[test]
fn a_positive_skips_the_read_until_the_touch_interval_elapses() {
    let store = FakeStore::with(vec![row("s1", "u1", false, Some(1_000_000))]);
    let cache = SessionCache::new();
    let start = 1_000_000;
    assert_eq!(
        block_on(session_for_claim(&cache, &store, "u1", Some("s1"), start)).as_deref(),
        Some("s1")
    );
    assert_eq!(store.find_count(), 1);
    assert_eq!(store.touch_count(), 0, "a fresh row is not touched");
    assert_eq!(
        block_on(session_for_claim(&cache, &store, "u1", Some("s1"), start + 1_000)).as_deref(),
        Some("s1")
    );
    assert_eq!(store.find_count(), 1, "the cached positive answered");

    let stale = start + TOUCH_INTERVAL_MS + 1;
    assert_eq!(
        block_on(session_for_claim(&cache, &store, "u1", Some("s1"), stale)).as_deref(),
        Some("s1")
    );
    assert_eq!(store.find_count(), 2);
    assert_eq!(store.touch_count(), 1, "a stale row is touched once");
    assert!(should_touch(None, 0), "never-used is always stale");
    assert!(!should_touch(Some(stale), stale + TOUCH_INTERVAL_MS - 1));
}

/// A claim whose user disagrees with the row is refused: the id alone is not
/// authority.
#[test]
fn a_session_only_counts_for_its_own_user() {
    let store = FakeStore::with(vec![row("s1", "u2", false, None)]);
    let cache = SessionCache::new();
    assert_eq!(block_on(session_for_claim(&cache, &store, "u1", Some("s1"), 0)), None);
    // A different store means different rows — and a first hand look, because the
    // cache above remembers only that s1 was not u1's.
    let store = FakeStore::with(vec![row("s1", "u1", false, None)]);
    let cache = SessionCache::new();
    assert_eq!(
        block_on(session_for_claim(&cache, &store, "u1", Some("s1"), 0)).as_deref(),
        Some("s1")
    );
}

/// A token with no `sessionId` claim predates session rows: it verifies, it is
/// simply not listable or revocable — so nothing is read for it.
#[test]
fn a_token_without_a_session_claim_reads_nothing() {
    let store = FakeStore::default();
    let cache = SessionCache::new();
    assert_eq!(block_on(session_for_claim(&cache, &store, "u1", None, 0)), None);
    assert_eq!(store.find_count(), 0);
}

/// The trim deletes revoked rows beyond the newest fifty and can never touch a
/// live row, so a login does not sign another device out.
#[test]
fn the_trim_keeps_the_newest_fifty_revoked_rows_and_never_a_live_one() {
    let mut rows: Vec<SessionSnapshot> = (0..55)
        .map(|i| row(&format!("revoked-{i}"), "u1", true, None))
        .collect();
    rows.insert(0, row("live", "u1", false, None));
    let trimmed = trim_plan(&rows);
    assert_eq!(trimmed.len(), 5, "{trimmed:?}");
    assert!(!trimmed.contains(&"live".to_owned()));
    assert_eq!(trimmed[0], "revoked-50");
    // Exactly fifty revoked rows means nothing is deleted.
    let fifty: Vec<SessionSnapshot> = (0..MAX_TRIMMED_ROWS)
        .map(|i| row(&format!("r{i}"), "u1", true, None))
        .collect();
    assert!(trim_plan(&fifty).is_empty());
}

/// "Sign out everywhere" leaves the caller's own session alone.
#[test]
fn revoking_every_session_spares_the_caller() {
    let rows = vec![
        row("mine", "u1", false, None),
        row("other", "u1", false, None),
        row("gone", "u1", true, None),
    ];
    assert_eq!(revoke_all_plan(&rows, Some("mine")), vec!["other"]);
    assert_eq!(revoke_all_plan(&rows, None), vec!["mine", "other"]);
}
