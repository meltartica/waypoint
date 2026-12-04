//! The dedupe window: one alert per key per window, in process.
//!
//! Ported from `lastSent` in `services/webhooks.ts`. The key is `type:dedupeKey`, so two
//! alerts are "the same alert" when they name the same thing — a key id, an account id — and
//! the window is per key. Throttling by event type instead would suppress the *second*
//! unrelated account that got benched, which is the alert an operator most needs.
//!
//! ## Why in-process, and what it costs
//!
//! Zero hops on the request path, like the account bench and for the same reason. The cost is
//! that each replica throttles independently, so **N replicas can send up to N duplicates per
//! window**. That is a deliberate trade: a duplicate alert is an annoyance, while a round trip
//! per refusal is a latency tax on every refused request.
//!
//! The map is bounded: a long-lived process must not accumulate one entry per key forever, and
//! a wholesale clear at the ceiling is the cheapest bound that keeps the recent window intact.
//! (The TS did the same, and the alternative — per-entry expiry with a sweep — is a timer for
//! a map whose entries are worth nothing once the window passes.)
//!
//! ## The Test button
//!
//! A "send a test alert" click must use a **unique** key per click, or the second click looks
//! broken: it is suppressed as a duplicate of the first. That is the caller's rule, recorded
//! here because this is the module that makes it necessary.

use std::collections::HashMap;
use std::sync::Mutex;

/// Above this many tracked keys, the map is cleared.
pub const MAX_TRACKED_KEYS: usize = 5_000;

/// A windowed dedupe map.
#[derive(Debug)]
pub struct Dedupe {
    window_ms: u64,
    seen: Mutex<HashMap<String, u64>>,
}

impl Dedupe {
    /// A window of `window_ms`.
    pub fn new(window_ms: u64) -> Self {
        Self {
            window_ms,
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// The window length.
    pub const fn window_ms(&self) -> u64 {
        self.window_ms
    }

    /// Whether this key may fire now. Records the fire when it answers `true`.
    ///
    /// A window of `0` allows everything: "no floor" is a configuration an operator may want,
    /// and it is spelled as the absence of a window rather than as a special case elsewhere.
    pub fn allow(&self, key: &str, now_ms: u64) -> bool {
        let mut seen = self.seen.lock().expect("dedupe lock");
        if let Some(last) = seen.get(key) {
            if self.window_ms > 0 && now_ms.saturating_sub(*last) < self.window_ms {
                return false;
            }
        }
        if seen.len() >= MAX_TRACKED_KEYS {
            seen.clear();
        }
        seen.insert(key.to_owned(), now_ms);
        true
    }

    /// How many keys are currently tracked, for a diagnostic.
    pub fn tracked(&self) -> usize {
        self.seen.lock().expect("dedupe lock").len()
    }
}

impl Default for Dedupe {
    fn default() -> Self {
        Self::new(super::deliver::DEFAULT_DEDUPE_MS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The invariant.** Within the window the second alert is suppressed, and after it the
    /// alert may fire again.
    #[test]
    fn a_key_fires_once_per_window() {
        let dedupe = Dedupe::new(60_000);
        assert!(dedupe.allow("request.failed:k1", 1_000));
        assert!(!dedupe.allow("request.failed:k1", 1_500));
        assert!(!dedupe.allow("request.failed:k1", 60_999));
        assert!(dedupe.allow("request.failed:k1", 61_000));
    }

    /// A different key is a different alert, and a window of zero allows everything.
    #[test]
    fn a_different_key_is_not_suppressed_and_a_zero_window_allows_all() {
        let dedupe = Dedupe::new(60_000);
        assert!(dedupe.allow("request.failed:k1", 1_000));
        assert!(dedupe.allow("request.failed:k2", 1_001));
        assert!(dedupe.allow("budget.threshold:k1", 1_002));

        let open = Dedupe::new(0);
        assert!(open.allow("k", 1));
        assert!(open.allow("k", 1));
    }

    /// The map is bounded, so a long-lived process does not grow one entry per key forever.
    #[test]
    fn the_tracked_map_is_bounded() {
        let dedupe = Dedupe::new(60_000);
        for index in 0..MAX_TRACKED_KEYS + 10 {
            assert!(dedupe.allow(&format!("k{index}"), 1_000));
        }
        assert!(dedupe.tracked() <= MAX_TRACKED_KEYS);
    }
}
