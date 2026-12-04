//! Tests for the lease: fail-closed acquisition, token-scoped release, renewal.

use super::*;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

/// An in-memory double. `acquire`/`renew` answers are scripted; the tokens
/// seen are recorded so the compare-and-set can be checked.
struct FakeStore {
    acquire: Result<bool, ()>,
    renew: Result<bool, ()>,
    acquires: AtomicU32,
    releases: AtomicU32,
    acquired_token: Mutex<Option<String>>,
    released_token: Mutex<Option<String>>,
}

impl FakeStore {
    fn new(acquire: Result<bool, ()>, renew: Result<bool, ()>) -> Self {
        Self {
            acquire,
            renew,
            acquires: AtomicU32::new(0),
            releases: AtomicU32::new(0),
            acquired_token: Mutex::new(None),
            released_token: Mutex::new(None),
        }
    }
}

impl LeaseStore for FakeStore {
    async fn acquire(&self, _key: &str, token: &str, _ttl: Duration) -> Result<bool, LeaseError> {
        self.acquires.fetch_add(1, Ordering::SeqCst);
        *self.acquired_token.lock().unwrap() = Some(token.to_owned());
        self.acquire.map_err(|_| LeaseError::new("unreachable"))
    }

    async fn renew(&self, _key: &str, _token: &str, _ttl: Duration) -> Result<bool, LeaseError> {
        self.renew.map_err(|_| LeaseError::new("unreachable"))
    }

    async fn release(&self, _key: &str, token: &str) -> Result<(), LeaseError> {
        self.releases.fetch_add(1, Ordering::SeqCst);
        *self.released_token.lock().unwrap() = Some(token.to_owned());
        Ok(())
    }
}

/// **The invariant.** Both mutating scripts are compare-and-set on the owner
/// token. A release that deletes unconditionally frees another replica's lock
/// as soon as ours has expired — the duplicate-charge bug this whole module
/// exists to prevent.
#[test]
fn the_scripts_compare_the_owner_before_releasing_or_renewing() {
    const COMPARE: &str = "if redis.call('get',KEYS[1]) == ARGV[1]";
    assert!(RELEASE_LUA.contains(COMPARE), "{RELEASE_LUA}");
    assert!(RENEW_LUA.contains(COMPARE), "{RENEW_LUA}");
    assert!(RELEASE_LUA.contains("redis.call('del',KEYS[1])"));
    assert!(RENEW_LUA.contains("redis.call('pexpire',KEYS[1],ARGV[2])"));
}

/// **The invariant.** An unreachable store means nobody acquires, so the job
/// is skipped. Running it unlocked would double-bill a provider.
#[tokio::test(start_paused = true)]
async fn redis_unreachable_skips_the_job_rather_than_running_unlocked() {
    let store = FakeStore::new(Err(()), Ok(true));
    let ran = AtomicBool::new(false);
    let (outcome, value) = with_lease(&store, "sweep", Duration::from_secs(60), || async {
        ran.store(true, Ordering::SeqCst);
        1
    })
    .await;
    assert_eq!(outcome, LeaseOutcome::Unavailable);
    assert_eq!(value, None);
    assert!(!ran.load(Ordering::SeqCst), "the job must not have run");
    assert_eq!(store.releases.load(Ordering::SeqCst), 0);
}

/// A lease held by another replica is a healthy hand-off, not an error, and
/// the job still must not run.
#[tokio::test(start_paused = true)]
async fn a_lease_held_elsewhere_skips_the_job() {
    let store = FakeStore::new(Ok(false), Ok(true));
    let ran = AtomicBool::new(false);
    let (outcome, value) = with_lease(&store, "sweep", Duration::from_secs(60), || async {
        ran.store(true, Ordering::SeqCst);
        1
    })
    .await;
    assert_eq!(outcome, LeaseOutcome::Busy);
    assert_eq!(value, None);
    assert!(!ran.load(Ordering::SeqCst));
    assert_eq!(store.acquires.load(Ordering::SeqCst), 1);
}

/// Winning the tick runs the job, returns its value, and releases with the
/// **same** token the acquire used — otherwise the compare in the Lua would
/// never match and every release would silently no-op until the TTL expired.
#[tokio::test(start_paused = true)]
async fn winning_the_tick_runs_the_job_and_releases_with_the_acquire_token() {
    let store = FakeStore::new(Ok(true), Ok(true));
    let (outcome, value) =
        with_lease(&store, "sweep", Duration::from_secs(60), || async { 7 }).await;
    assert_eq!(outcome, LeaseOutcome::Acquired);
    assert_eq!(value, Some(7));
    assert_eq!(store.releases.load(Ordering::SeqCst), 1);
    let acquired = store.acquired_token.lock().unwrap().clone();
    assert!(acquired.as_deref().is_some_and(|t| !t.is_empty()));
    assert_eq!(acquired, store.released_token.lock().unwrap().clone());
}

/// A tick can outlive its TTL. Losing it mid-run does not abort the work
/// already in progress, but it must be reported: another replica may now be
/// running the same job, and a silent "acquired" would hide that.
#[tokio::test(start_paused = true)]
async fn losing_the_lease_mid_run_reports_busy_but_keeps_the_result() {
    let store = FakeStore::new(Ok(true), Ok(false));
    let (outcome, value) = with_lease(&store, "sweep", Duration::from_secs(2), || async {
        tokio::time::sleep(Duration::from_secs(3)).await;
        9
    })
    .await;
    assert_eq!(outcome, LeaseOutcome::Busy, "a lost lease must be visible");
    assert_eq!(value, Some(9), "the job had already run");
    assert!(!outcome.certainly_ran(), "Busy is the ambiguous outcome");
}

/// The renewal cadence is half the TTL with a one-second floor: too late and
/// the lease expires under a live owner, too early and a short TTL becomes a
/// busy loop.
#[test]
fn renewal_is_half_the_ttl_with_a_one_second_floor() {
    assert_eq!(
        renew_interval(Duration::from_secs(60)),
        Duration::from_secs(30)
    );
    assert_eq!(
        renew_interval(Duration::from_secs(2)),
        Duration::from_secs(1)
    );
    assert_eq!(renew_interval(Duration::from_millis(500)), MIN_RENEW_EVERY);
    assert_eq!(ttl_millis(Duration::ZERO), 1, "a zero PX expires instantly");
    assert_eq!(ttl_millis(Duration::from_millis(1500)), 1500);
}

/// A connection error's text can quote the URL, and the URL carries the
/// password. Every failure is a fixed reason, so no lease log can leak it.
#[test]
fn a_lease_failure_never_carries_connection_details() {
    let err = LeaseError::new("acquire timed out");
    assert_eq!(format!("{err}"), "lease store: acquire timed out");
    assert!(!format!("{err}").contains("redis://"));
}
