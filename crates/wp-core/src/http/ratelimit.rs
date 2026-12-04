//! A process-local fixed-window rate limiter.
//!
//! Ported from `packages/utils/src/rate-limiter.ts`, including the two bugs that
//! lived in it, because both were silent.
//!
//! ## Process-local on purpose
//!
//! That is a real limitation, not an oversight: with N replicas each admits up to
//! `max_requests` per window, so the effective ceiling is **N times** the
//! configured one. Making it exact needs shared state (Redis), and that must not be
//! added to this type behind the caller's back — a Redis round trip whose failure
//! mode is "fail open or fail closed" is a decision the caller has to make.
//! `apps/api/src/middleware/protocol-auth.ts` documents the per-replica semantics
//! at the enforcement site; the Rust port keeps the same contract.
//!
//! ## The two bugs, encoded as tests
//!
//! - **`allowed` compared the window's COUNT against `windowMs`** (a duration in
//!   milliseconds) instead of against `max_requests`. Any limit below 1000 was
//!   unreachable, so the limiter never blocked anything.
//! - **The map grew without bound**: an entry was only replaced when its own key
//!   was used again, so a key seen once stayed forever. Under a gateway key per
//!   client that is a slow leak; under a key per request it is a fast one. The
//!   reap is amortised over normal traffic (at most one pass per window) rather
//!   than run on a timer, because a limiter with no traffic has nothing to forget.
//!
//! ## `try_consume` is the only correct entry point
//!
//! [`RateLimiter::check`] followed by [`RateLimiter::consume`] lets an unbounded
//! number of callers see the same `remaining` before any of them spends it.
//! `check` exists for reporting, and `try_consume` is the atomic pair.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Window length and ceiling.
#[derive(Debug, Clone, Copy)]
pub struct RateLimiterOptions {
    /// The window. Longer than the longest burst a client may make.
    pub window: Duration,
    /// Requests allowed per window per key.
    pub max_requests: u32,
}

/// The answer to one `check`, and the shape a client's headers are built from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitResult {
    /// Whether one more request may be admitted.
    pub allowed: bool,
    /// Requests left in this window, never negative.
    pub remaining: u32,
    /// Absolute epoch milliseconds when the window resets.
    pub reset_at_ms: u64,
}

#[derive(Debug, Clone, Copy)]
struct Window {
    count: u32,
    reset_at_ms: u64,
}

#[derive(Debug, Default)]
struct State {
    windows: HashMap<String, Window>,
    next_sweep_at_ms: u64,
}

/// The limiter. One per bucket family (per key, per user, per route).
#[derive(Debug)]
pub struct RateLimiter {
    state: Mutex<State>,
    window_ms: u64,
    max_requests: u32,
}

impl RateLimiter {
    /// Build a limiter. A `window` of zero is treated as one millisecond rather
    /// than as "no window", which would never reset.
    pub fn new(opts: RateLimiterOptions) -> Self {
        Self {
            state: Mutex::new(State::default()),
            window_ms: u64::try_from(opts.window.as_millis().max(1)).unwrap_or(u64::MAX),
            max_requests: opts.max_requests,
        }
    }

    /// Whether `key` is under its limit. Does **not** consume.
    pub fn check(&self, key: &str) -> RateLimitResult {
        self.check_at(key, now_ms())
    }

    /// Spend one request. Call only after [`Self::check`] proved it is allowed,
    /// or call [`Self::try_consume`] instead.
    pub fn consume(&self, key: &str) {
        self.consume_at(key, now_ms());
    }

    /// Check and spend in one step: the only correct way to use this type, since
    /// `check` then `consume` admits every caller that looked before any of them
    /// spent.
    pub fn try_consume(&self, key: &str) -> bool {
        self.try_consume_at(key, now_ms())
    }

    /// Keys currently tracked. Exposed so the pruning is testable.
    pub fn tracked(&self) -> usize {
        self.lock().windows.len()
    }

    fn check_at(&self, key: &str, now_ms: u64) -> RateLimitResult {
        let mut state = self.lock();
        let window = self.window_for(&mut state, key, now_ms);
        RateLimitResult {
            allowed: window.count < self.max_requests,
            remaining: self.max_requests.saturating_sub(window.count),
            reset_at_ms: window.reset_at_ms,
        }
    }

    fn consume_at(&self, key: &str, now_ms: u64) {
        let mut state = self.lock();
        let window = self.window_for(&mut state, key, now_ms);
        self.store(
            &mut state,
            key,
            window.count.saturating_add(1),
            window.reset_at_ms,
        );
    }

    fn try_consume_at(&self, key: &str, now_ms: u64) -> bool {
        let mut state = self.lock();
        let window = self.window_for(&mut state, key, now_ms);
        if window.count >= self.max_requests {
            return false;
        }
        self.store(&mut state, key, window.count + 1, window.reset_at_ms);
        true
    }

    /// Write a count back under its existing reset time, so spending does not
    /// extend a window (a sliding window is a different, more expensive policy).
    fn store(&self, state: &mut State, key: &str, count: u32, reset_at_ms: u64) {
        state
            .windows
            .insert(key.to_owned(), Window { count, reset_at_ms });
    }

    /// The current window for `key`, creating it if absent and reaping expired
    /// windows on the way.
    fn window_for(&self, state: &mut State, key: &str, now_ms: u64) -> Window {
        if let Some(existing) = state.windows.get(key) {
            if now_ms < existing.reset_at_ms {
                return *existing;
            }
        }
        if !state.windows.is_empty() && now_ms >= state.next_sweep_at_ms {
            state
                .windows
                .retain(|_, window| now_ms < window.reset_at_ms);
            state.next_sweep_at_ms = now_ms.saturating_add(self.window_ms);
        }
        let fresh = Window {
            count: 0,
            reset_at_ms: now_ms.saturating_add(self.window_ms),
        };
        state.windows.insert(key.to_owned(), fresh);
        fresh
    }

    /// A panicked thread must not take the limiter down with it: the state is a
    /// counter map, so recovering it is always correct and refusing every request
    /// afterwards is not.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Epoch milliseconds. Monotonicity is not required: the state holds absolute
/// reset times, so a clock step back only delays a reset.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limiter(max_requests: u32) -> RateLimiter {
        RateLimiter::new(RateLimiterOptions {
            window: Duration::from_secs(60),
            max_requests,
        })
    }

    /// **The invariant.** A small limit must actually block. The first version
    /// compared the count against `window_ms`, so every limit under 1000 was
    /// unreachable and the control did nothing.
    #[test]
    fn a_limit_below_one_thousand_is_still_enforced() {
        let limiter = limiter(2);
        assert!(limiter.try_consume_at("k", 1_000));
        assert!(limiter.try_consume_at("k", 1_000));
        assert!(
            !limiter.try_consume_at("k", 1_000),
            "the third must be refused"
        );
        let result = limiter.check_at("k", 1_000);
        assert!(!result.allowed);
        assert_eq!(result.remaining, 0);
        assert_eq!(result.reset_at_ms, 61_000);
    }

    /// `check` reports, `consume` spends. If `check` spent, a client that read the
    /// headers would be charged twice for one request.
    #[test]
    fn check_reports_without_spending() {
        let limiter = limiter(2);
        assert_eq!(limiter.check_at("k", 0).remaining, 2);
        assert_eq!(
            limiter.check_at("k", 0).remaining,
            2,
            "check spent the bucket"
        );
        limiter.consume_at("k", 0);
        assert_eq!(limiter.check_at("k", 0).remaining, 1);
    }

    /// A fixed window resets at its own length, and spending inside it never
    /// extends the reset (that would be a sliding window, which this is not).
    #[test]
    fn a_window_resets_after_its_length_but_spending_does_not_extend_it() {
        let limiter = limiter(1);
        assert!(limiter.try_consume_at("k", 0));
        assert_eq!(limiter.check_at("k", 500).reset_at_ms, 60_000);
        assert!(!limiter.try_consume_at("k", 59_999));
        assert!(limiter.try_consume_at("k", 60_000), "the window has rolled");
    }

    /// **The invariant.** Keys seen once must not accumulate forever: the map is
    /// reaped as traffic flows, so it cannot grow past the keys seen within
    /// roughly two windows.
    #[test]
    fn expired_keys_are_reaped_so_the_map_cannot_grow_without_bound() {
        let limiter = RateLimiter::new(RateLimiterOptions {
            window: Duration::from_millis(1_000),
            max_requests: 5,
        });
        for key in ["a", "b", "c"] {
            assert!(limiter.try_consume_at(key, 0));
        }
        assert_eq!(limiter.tracked(), 3);
        // Well past the reset: touching any key reaps the dead ones first.
        assert!(limiter.try_consume_at("fresh", 5_000));
        assert_eq!(limiter.tracked(), 1, "stale windows were not reaped");
    }
}
