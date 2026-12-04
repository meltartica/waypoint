//! What a request must release when it is *really* over, and one-shot release.
//!
//! The concurrency slot is the one piece of accounting in this gateway that cannot
//! be tied to a function's return: a streaming route returns as soon as it has
//! built its body, and the generation keeps running for as long as the model
//! thinks. `AGENTS.md` §9 states the rule, and the TS measured it: a slot released
//! when the handler returned made `GATEWAY_MAX_INFLIGHT` a cap on *handlers*
//! rather than on work.
//!
//! Two primitives, and both exist for a failure mode rather than a preference:
//!
//! - [`Slot`] releases **once**. Normal completion, a client hang-up and a
//!   mid-stream error can all reach the same release, and a double release drifts
//!   the counter below the real concurrency until the cap stops rejecting anything.
//!   `Drop` releases too, which is what covers a body that is never polled at all
//!   (a 204, a HEAD, a client that vanished before the first read).
//! - [`ReleaseSet`] collects what a **request** claimed while it was being served —
//!   the per-key concurrency slot, registered by `requireCaller`, which runs
//!   *inside* the router and therefore cannot be registered before it. Draining is
//!   idempotent by construction: the list is swapped out, so a second drain sees an
//!   empty vector rather than a second release.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// One releasable claim, released exactly once however it ends.
pub struct Slot {
    done: AtomicBool,
    action: Mutex<Option<Box<dyn FnOnce() + Send + 'static>>>,
    released: Arc<AtomicU64>,
}

impl Slot {
    /// Build a slot. `action` runs on the first release and never again.
    ///
    /// `released` is the shared counter the process-level snapshot reads, so a
    /// leaked slot shows up as `released < admitted` instead of silently shrinking
    /// the effective cap.
    pub fn new(released: Arc<AtomicU64>, action: impl FnOnce() + Send + 'static) -> Self {
        Self {
            done: AtomicBool::new(false),
            action: Mutex::new(Some(Box::new(action))),
            released,
        }
    }

    /// Release. `true` when this call did it, `false` for every later call.
    pub fn release(&self) -> bool {
        if self.done.swap(true, Ordering::SeqCst) {
            return false;
        }
        self.released.fetch_add(1, Ordering::SeqCst);
        // The closure is taken before it runs, so a `release` reached from inside
        // it (a slot whose action drops another slot) cannot deadlock on this lock.
        let action = self
            .action
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .take();
        if let Some(action) = action {
            action();
        }
        true
    }

    /// Whether the release has already happened.
    pub fn is_released(&self) -> bool {
        self.done.load(Ordering::SeqCst)
    }
}

impl Drop for Slot {
    /// The last exit path: a body that is dropped without ever being polled.
    fn drop(&mut self) {
        self.release();
    }
}

/// Everything one request claimed, released together at its real end.
#[derive(Default)]
pub struct ReleaseSet {
    items: Mutex<Vec<Box<dyn FnOnce() + Send + 'static>>>,
}

impl ReleaseSet {
    /// An empty set.
    pub fn new() -> Self {
        Self::default()
    }

    /// Add one release, to be run when the request ends.
    pub fn register(&self, release: impl FnOnce() + Send + 'static) {
        self.items
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .push(Box::new(release));
    }

    /// Run every release and empty the set. A second call does nothing.
    pub fn drain(&self) -> usize {
        let items = {
            let mut guard = self.items.lock().unwrap_or_else(|poison| poison.into_inner());
            std::mem::take(&mut *guard)
        };
        let count = items.len();
        for release in items {
            release();
        }
        count
    }

    /// How many releases are still registered.
    pub fn pending(&self) -> usize {
        self.items
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The invariant every caller depends on: a release is a single fact. A double
    /// release is what makes a counter drift below the truth, at which point the cap
    /// stops rejecting anything and the process dies under its real limit.
    #[test]
    fn a_slot_releases_exactly_once_however_many_paths_reach_it() {
        let released = Arc::new(AtomicU64::new(0));
        let slot = Slot::new(released.clone(), || {});
        assert!(slot.release());
        assert!(!slot.release(), "the second call is a no-op");
        assert_eq!(released.load(Ordering::SeqCst), 1);
        drop(slot);
        assert_eq!(released.load(Ordering::SeqCst), 1, "drop does not double count");
    }

    /// A body dropped without being polled still releases, which is the exit path a
    /// `Drop` impl exists for.
    #[test]
    fn a_dropped_slot_releases() {
        let released = Arc::new(AtomicU64::new(0));
        {
            let _slot = Slot::new(released.clone(), || {});
        }
        assert_eq!(released.load(Ordering::SeqCst), 1);
    }

    /// Draining is idempotent, and every registered release runs on the first drain.
    #[test]
    fn a_release_set_drains_once_and_runs_everything() {
        let hits = Arc::new(AtomicU64::new(0));
        let set = ReleaseSet::new();
        for _ in 0..3 {
            let hits = hits.clone();
            set.register(move || {
                hits.fetch_add(1, Ordering::SeqCst);
            });
        }
        assert_eq!(set.pending(), 3);
        assert_eq!(set.drain(), 3);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert_eq!(set.drain(), 0, "the second drain finds nothing");
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }
}
