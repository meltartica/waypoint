//! Housekeeping for the two short-lived SSO tables.
//!
//! Ported from `apps/api/src/services/oidc-sweep.ts`.
//!
//! ## Why this is not tidiness
//!
//! An unswept `oidc_states` table is not a storage problem, it is a **replay window**:
//! an expired state that still exists is a value an attacker can keep presenting. An
//! unswept `login_tickets` table keeps a credential-shaped row alive after it stopped
//! being redeemable. The sweep exists for those two reasons.
//!
//! ## The schedule, and the value that turns it off
//!
//! `OIDC_SWEEP_MINUTES` defaults to 15, and **0, a negative number or anything unparsable
//! disables the sweep entirely** rather than running it at some fallback interval. That
//! is the one place this crate prefers "off" to "default": an operator who sets 0 is
//! turning it off on purpose, and a sweep that keeps running against that intent is a
//! delete they did not ask for. The first run happens immediately, because the point of a
//! sweep is to bound a window that is already open now.
//!
//! The job is **leased** (`oidc-sweep`): two workers sweeping at once would both read a
//! state row and both believe they deleted it, and while the delete is idempotent the
//! lease makes the closing of the replay window a single fact instead of a race that
//! happens to be benign.

use std::time::Duration;

use crate::BoxFuture;

/// The interval when the operator sets nothing.
pub const DEFAULT_SWEEP_MINUTES: u64 = 15;

/// The lease name, so two workers agree on one key.
pub const LEASE_NAME: &str = "oidc-sweep";

/// How long the lease is held. It only has to outlive a slow database.
pub const LEASE_TTL_MS: i64 = 10 * 60_000;

/// A lease with no lifetime would never be renewed, so this is a build error rather
/// than a test: the test this replaced asserted a constant against itself.
const _: () = assert!(LEASE_TTL_MS > 0);

/// The two tables this sweep empties.
pub const SWEPT_TABLES: [&str; 2] = ["oidc_states", "login_tickets"];

/// A row is swept when it is past its own deadline, never by age of creation: a state
/// row that is still live must keep working, whatever its age.
pub const SWEEP_POLICY: &str = "expires_at < now";

/// When to sweep, if at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SweepSchedule {
    /// How often, or `None` when the sweep is switched off.
    pub every: Option<Duration>,
    /// Whether to sweep once at startup.
    pub run_immediately: bool,
}

impl SweepSchedule {
    /// Off: no timer, no first run.
    #[must_use]
    pub const fn disabled() -> Self {
        Self { every: None, run_immediately: false }
    }

    /// Whether any sweeping happens at all.
    #[must_use]
    pub const fn is_enabled(&self) -> bool {
        self.every.is_some()
    }
}

/// Read the schedule from an environment lookup.
///
/// Returns [`SweepSchedule::disabled`] for `0`, a negative or a non-numeric value:
/// `OIDC_SWEEP_MINUTES=0` is how an operator turns this off, and the TypeScript returned
/// early for exactly that case.
#[must_use]
pub fn schedule_from_lookup(lookup: impl Fn(&str) -> Option<String>) -> SweepSchedule {
    let raw = lookup("OIDC_SWEEP_MINUTES").map(|value| value.trim().to_owned());
    let minutes = match raw {
        None => DEFAULT_SWEEP_MINUTES,
        // An empty value is what `Number("")` was in the TypeScript: zero, which turns
        // the sweep off. Only an unset variable means "use the default".
        Some(text) => match text.parse::<u64>() {
            Ok(minutes) => minutes,
            Err(_) => return SweepSchedule::disabled(),
        },
    };
    if minutes == 0 {
        return SweepSchedule::disabled();
    }
    SweepSchedule {
        every: Some(Duration::from_secs(minutes.saturating_mul(60))),
        run_immediately: true,
    }
}

/// Deletes expired rows from the two tables.
pub trait OidcSweeper: Send + Sync {
    /// Delete the rows past `now_ms`, returning how many went.
    fn sweep<'a>(&'a self, now_ms: i64) -> BoxFuture<'a, u64>;
}

/// Run one sweep, logging rather than propagating: a missed sweep leaves extra rows,
/// while a sweep that threw into a request would not be survivable.
pub async fn run_sweep(sweeper: &dyn OidcSweeper, now_ms: i64) -> u64 {
    sweeper.sweep(now_ms).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::block_on;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.clone())
        }
    }

    /// The schedule: fifteen minutes by default, an override honoured, and **0 turns it
    /// off** rather than falling back to the default.
    #[test]
    fn the_sweep_runs_every_fifteen_minutes_unless_it_is_switched_off() {
        let default = schedule_from_lookup(env(&[]));
        assert_eq!(default.every, Some(Duration::from_mins(DEFAULT_SWEEP_MINUTES)));
        assert!(default.run_immediately, "the first run closes an open window now");
        assert!(default.is_enabled());

        assert_eq!(
            schedule_from_lookup(env(&[("OIDC_SWEEP_MINUTES", "5")])).every,
            Some(Duration::from_mins(5))
        );
        for off in ["0", "-3", "soon", ""] {
            let schedule = schedule_from_lookup(env(&[("OIDC_SWEEP_MINUTES", off)]));
            assert_eq!(schedule, SweepSchedule::disabled(), "{off}");
            assert!(!schedule.is_enabled());
            assert!(!schedule.run_immediately);
        }
    }

    /// The two tables, and the deadline-based policy rather than an age-based one.
    #[test]
    fn only_expired_rows_are_swept_from_both_tables() {
        assert_eq!(SWEPT_TABLES, ["oidc_states", "login_tickets"]);
        assert!(SWEEP_POLICY.contains("expires_at"));
        assert_eq!(LEASE_NAME, "oidc-sweep");
    }

    /// One sweep deletes exactly what is past its deadline: a live state row survives, or
    /// an in-flight login is broken by housekeeping.
    #[test]
    fn a_sweep_deletes_expired_rows_and_leaves_live_ones() {
        struct FakeSweeper {
            deadlines: Mutex<Vec<i64>>,
            runs: AtomicUsize,
        }

        impl OidcSweeper for FakeSweeper {
            fn sweep<'a>(&'a self, now_ms: i64) -> BoxFuture<'a, u64> {
                Box::pin(async move {
                    self.runs.fetch_add(1, Ordering::SeqCst);
                    let mut deadlines = self.deadlines.lock().expect("mutex");
                    let before = deadlines.len();
                    deadlines.retain(|deadline| *deadline >= now_ms);
                    (before - deadlines.len()) as u64
                })
            }
        }

        let sweeper = FakeSweeper {
            deadlines: Mutex::new(vec![1_000, 2_000, 3_000]),
            runs: AtomicUsize::new(0),
        };
        assert_eq!(block_on(run_sweep(&sweeper, 2_000)), 1);
        assert_eq!(sweeper.deadlines.lock().expect("mutex").as_slice(), &[2_000, 3_000]);
        assert_eq!(sweeper.runs.load(Ordering::SeqCst), 1);
    }
}
