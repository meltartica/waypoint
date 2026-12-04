//! The clock, injected.
//!
//! Two clocks live in this process and they are **not** the same type, for a reason
//! `wp-admin`'s docs state: `wp_admin::Clock` returns **server-local naive** time,
//! because that is the frame every money decision uses (a `month` budget resets on the
//! first of the calendar month as the server reckons it, and `billing`'s `YYYY-MM`
//! window is the same frame). `wp_adapters::Clock` returns Unix seconds plus monotonic
//! milliseconds, because that is what token expiry and a latency measurement need.
//!
//! Making one clock serve both would force one frame on the other, and the failure is
//! silent: a budget that resets at the wrong hour, or a latency measured against a
//! wall clock that stepped.
//!
//! ## The request path's own clock is `Instant`-based
//!
//! [`crate::state::InfraState::now_ms`] derives milliseconds from a `started` instant
//! rather than reading the system clock on every request. That is deliberate: it is
//! cheap, monotonic, and a backwards step cannot make a revoked session look live.

use chrono::NaiveDateTime;
use std::sync::Arc;
use wp_admin::Clock as AdminClock;

/// Server-local time, for the money decisions.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemAdminClock;

impl AdminClock for SystemAdminClock {
    fn now(&self) -> NaiveDateTime {
        chrono::Local::now().naive_local()
    }
}

/// The adapters' clock, which `wp-adapters` already implements.
pub fn adapter_clock() -> Arc<dyn wp_adapters::Clock + Send + Sync> {
    Arc::new(wp_adapters::SystemClock)
}

/// The admin clock, behind an `Arc` for the state.
pub fn admin_clock() -> Arc<dyn AdminClock + Send + Sync> {
    Arc::new(SystemAdminClock)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The admin clock is server-local, and a calendar month read from it is the
    /// server's month. Comparing it against UTC would pass on a machine at offset zero
    /// and fail everywhere else, which is why this asserts the relationship rather than
    /// a value.
    #[test]
    fn the_admin_clock_is_server_local() {
        let now = SystemAdminClock.now();
        let utc = chrono::Utc::now().naive_utc();
        let local = chrono::Local::now().naive_local();
        let offset = (local - utc).num_seconds().abs();
        let drift = (now - local).num_seconds().abs();
        assert!(drift < 5, "the clock must be the server's own frame");
        assert!(offset < 86_400, "no timezone is more than a day from UTC");
    }

    /// The adapters' clock is Unix **seconds**, which is what a token's `exp` is in.
    #[test]
    fn the_adapter_clock_reports_unix_seconds() {
        let clock = adapter_clock();
        let seconds = clock.now_unix();
        assert!(seconds > 1_600_000_000, "a plausible epoch second");
        assert!(clock.now_ms() > 0);
    }
}
