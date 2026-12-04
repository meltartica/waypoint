//! A cross-replica lease for background work, on Redis.
//!
//! Ported from `apps/api/src/services/lease.ts`. The reasoning below is the
//! specification, so it comes across intact.
//!
//! ## Why a boolean is not enough
//!
//! Every scheduler and sweep in the process already guards against overlapping
//! *itself* with a module-level flag. That answers one question only: "is a sweep
//! already running in THIS process". It says nothing about a second container, and
//! there are two routine ways a second one appears:
//!
//! - `docker compose up -d --scale worker=2`, or
//! - a rolling restart, where the old and the new container are both alive for a
//!   few seconds and both own a live timer.
//!
//! Without a shared lock each of those runs every due task twice, sends two
//! notifications for one expiring credential, and **bills a provider for both**.
//! The in-process flag and the lease are both required: one stops a slow sweep
//! stacking, the other stops two containers paying for the same task.
//!
//! ## The shape
//!
//! One Redis key per job: whoever sets it with `SET … PX <ttl> NX` owns the tick.
//! It is released in the `finally`-equivalent rather than left to expire, so the
//! normal cadence is never blocked by the previous holder. The TTL exists for a
//! holder that **died** mid-tick, and is therefore generously longer than one
//! tick. A long tick (a task sweep can run 20 tasks of up to 5 minutes each)
//! renews while it works, because a TTL that expires under a live owner hands the
//! same work to a second process.
//!
//! Both scripts compare the stored token before mutating. A **release that deletes
//! unconditionally** would free another replica's lock the moment this one's TTL
//! had already expired and been re-acquired — so the compare is not decoration,
//! it is the whole correctness argument, and [`RELEASE_LUA`] is asserted on below.
//!
//! ## Why this gets its own Redis connection
//!
//! `services/redis.ts` is pub/sub: fire-and-forget, never awaits a reply, and its
//! only cost of failure is a stale cache for ten seconds. A lease needs awaited
//! commands and a real failure signal, so this module opens its own command
//! connection with a hard deadline on every command ([`COMMAND_TIMEOUT`]).
//!
//! Two failure modes were measured in the TS version and are encoded here:
//! refusing to queue makes the FIRST command of a process race the connect
//! ("Stream isn't writeable"), while an unbounded offline queue makes `SET NX`
//! wait for a reconnect that may never come. So: queue, and put a deadline on
//! every command instead.
//!
//! ## Failure policy
//!
//! An unreachable Redis means **nobody acquires** and the job is **skipped**, not
//! run unlocked. For this class of work a missed tick is a retry in 60 seconds,
//! while an unlocked run is a duplicate charge.

use std::future::Future;
use std::time::Duration;

use uuid::Uuid;

/// Every lease key starts here, so one `SCAN` can find them all.
pub const KEY_PREFIX: &str = "waypoint:lease:";

/// Renew at half the TTL, so one lost renewal is not yet an expired lease.
pub const RENEW_DIVISOR: u32 = 2;

/// Renewing faster than this is noise; the floor also keeps a short test TTL from
/// turning into a busy loop.
pub const MIN_RENEW_EVERY: Duration = Duration::from_secs(1);

/// The per-command deadline. Mirrors the TS `commandTimeout: 2_000`. A lease that
/// hangs is worse than a lease that fails: the caller's cadence retries a failure.
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(2);

/// Milliseconds for a Redis `PX`, never zero: a zero TTL would expire the key
/// before the job it was meant to guard even started.
pub fn ttl_millis(ttl: Duration) -> u64 {
    u64::try_from(ttl.as_millis().max(1)).unwrap_or(u64::MAX)
}

/// Compare-and-delete. Returns 1 when we still owned the key, 0 when a second
/// holder had already taken it over.
pub const RELEASE_LUA: &str = r#"
if redis.call('get',KEYS[1]) == ARGV[1] then
  return redis.call('del',KEYS[1])
else
  return 0
end
"#;

/// Compare-and-pexpire. Same compare, same reason: extending someone else's lease
/// would double its life and keep the real owner's work blocked.
pub const RENEW_LUA: &str = r#"
if redis.call('get',KEYS[1]) == ARGV[1] then
  return redis.call('pexpire',KEYS[1],ARGV[2])
else
  return 0
end
"#;

/// What one tick did. `Busy` and `Unavailable` are both "did nothing this tick"
/// and are **not errors**: the caller's cadence retries. They are distinguished so
/// a log can tell a healthy hand-off from a broken Redis.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseOutcome {
    /// This process ran the job and (as far as it knows) held the lease throughout.
    Acquired,
    /// Someone else holds the lease, or we lost it mid-tick.
    Busy,
    /// The store could not be reached, so nobody acquired it.
    Unavailable,
}

impl LeaseOutcome {
    /// True when the outcome on its own proves the job did not run: `Unavailable`
    /// means nobody acquired, `Acquired` means we ran it. `Busy` is the ambiguous
    /// one (held elsewhere, or lost mid-tick), so it answers `false` — the value
    /// [`with_lease`] returns alongside the outcome is what settles it.
    pub fn certainly_ran(self) -> bool {
        matches!(self, Self::Acquired)
    }
}

/// A lease-store failure, reduced to a fixed reason.
///
/// Deliberately **not** a message built from the Redis error: a `REDIS_URL` can
/// carry a password, and a connection error's text can quote the URL. A static
/// reason is enough to tell "unreachable" from "timed out" in a log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("lease store: {reason}")]
pub struct LeaseError {
    /// What failed, e.g. `"acquire timed out"`.
    pub reason: &'static str,
}

impl LeaseError {
    /// Build one. `reason` must be a static fact, never interpolated text.
    pub const fn new(reason: &'static str) -> Self {
        Self { reason }
    }
}

/// The three commands a lease needs. Implemented by [`RedisLeaseStore`] in
/// production and by an in-memory double in the tests, so the fail-closed policy
/// is provable without a network.
#[allow(async_fn_in_trait)] // awaited in place by `with_lease`; never boxed as a `dyn`
pub trait LeaseStore {
    /// `SET key token PX ttl NX`. `Ok(true)` means this process owns the tick,
    /// `Ok(false)` means someone else does, `Err` means the answer is unknown.
    async fn acquire(&self, key: &str, token: &str, ttl: Duration) -> Result<bool, LeaseError>;

    /// `RENEW_LUA`. `Ok(false)` means the key is no longer ours.
    async fn renew(&self, key: &str, token: &str, ttl: Duration) -> Result<bool, LeaseError>;

    /// `RELEASE_LUA`. Best effort: the TTL is the fallback.
    async fn release(&self, key: &str, token: &str) -> Result<(), LeaseError>;
}

/// How often to renew a lease of `ttl`: half of it, but never more than once a
/// second.
pub fn renew_interval(ttl: Duration) -> Duration {
    (ttl / RENEW_DIVISOR).max(MIN_RENEW_EVERY)
}

/// Run `job` only if this process wins the named lease.
///
/// Returns the outcome **and** the job's value when it ran, because "did the job
/// run" cannot be read off the outcome alone: a lease lost mid-tick still ran it.
/// `(Busy, Some(_))` means "ran, and another replica may also have".
///
/// A panicking `job` skips the release; the TTL is the fallback (there is no
/// `finally` in Rust). That costs one skipped tick, not a stall.
pub async fn with_lease<S, T, F, Fut>(
    store: &S,
    name: &str,
    ttl: Duration,
    job: F,
) -> (LeaseOutcome, Option<T>)
where
    S: LeaseStore,
    F: FnOnce() -> Fut,
    Fut: Future<Output = T>,
{
    let key = format!("{KEY_PREFIX}{name}");
    // A fresh token per tick, and both mutating scripts compare against it: a
    // renewal that arrives after our TTL expired cannot extend a NEW holder's
    // lease, and a release cannot delete one.
    let token = Uuid::new_v4().to_string();

    match store.acquire(&key, &token, ttl).await {
        // Fail closed. A missed tick is a retry in 60s; an unlocked run is a
        // duplicate charge.
        Err(_) => return (LeaseOutcome::Unavailable, None),
        Ok(false) => return (LeaseOutcome::Busy, None),
        Ok(true) => {}
    }

    let mut lost = false;
    let mut job = std::pin::pin!(job());
    let mut renew_at = tokio::time::Instant::now() + renew_interval(ttl);
    let value = loop {
        tokio::select! {
            output = &mut job => break output,
            _ = tokio::time::sleep_until(renew_at) => {
                // A zero reply means the key now belongs to someone else: keep
                // working, but report it so the caller knows to check. A *failed*
                // renewal is only retried on the next tick — the TTL is still ours
                // until it expires, and one lost command is not a lost lease.
                if let Ok(false) = store.renew(&key, &token, ttl).await {
                    lost = true;
                }
                renew_at = tokio::time::Instant::now() + renew_interval(ttl);
            }
        }
    };

    // Released rather than left to expire, so the normal cadence is never blocked
    // by the previous holder. A failed release costs one skipped tick.
    let _ = store.release(&key, &token).await;

    let outcome = if lost {
        LeaseOutcome::Busy
    } else {
        LeaseOutcome::Acquired
    };
    (outcome, Some(value))
}
mod redis_store;

pub use redis_store::RedisLeaseStore;

#[cfg(test)]
mod tests;
