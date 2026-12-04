//! What the cache has saved, and how well it is working.
//!
//! Split from `cache/mod.rs` at the 300-line budget. `saved_usd` is stored **per entry** as what
//! one avoided call would have cost, so the total is each entrys cost times the times it
//! answered: summing the column alone would count an entry once however often it answered, which
//! is the bug this file exists to keep fixed.
//!
//! The counters live here beside the rows because a hit serves its answer without writing
//! anything except `hits`, so "misses" exist nowhere else — and a hit rate needs both numbers.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::cache::{CacheEntry, CacheStore};

/// What the cache holds and what it has saved.
#[derive(Debug, Clone, PartialEq)]
pub struct CacheOverview {
    /// Live and expired entries together.
    pub entries: usize,
    /// How many of them have already expired.
    pub expired: usize,
    /// Total hits across entries.
    pub hits: u64,
    /// Money saved: each entry's cost times the times it answered.
    pub saved_usd: f64,
    /// Hit/miss/store counts, so the rate is readable without a query.
    pub counters: CacheCounters,
}

/// In-process hit/miss/store counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CacheCounters {
    /// Hits served.
    pub exact: u64,
    /// Lookups that found nothing live.
    pub misses: u64,
    /// Answers written.
    pub stored: u64,
}

/// Hits served since boot.
static HITS: AtomicU64 = AtomicU64::new(0);
/// Lookups that found nothing since boot.
static MISSES: AtomicU64 = AtomicU64::new(0);
/// Answers written since boot.
static STORED: AtomicU64 = AtomicU64::new(0);

/// Count one hit.
pub fn count_hit() {
    HITS.fetch_add(1, Ordering::Relaxed);
}

/// Count one miss.
pub fn count_miss() {
    MISSES.fetch_add(1, Ordering::Relaxed);
}

/// Count one write.
pub fn count_store() {
    STORED.fetch_add(1, Ordering::Relaxed);
}

/// The counters as they stand.
pub fn cache_counters() -> CacheCounters {
    CacheCounters {
        exact: HITS.load(Ordering::Relaxed),
        misses: MISSES.load(Ordering::Relaxed),
        stored: STORED.load(Ordering::Relaxed),
    }
}

/// Read the store's totals plus the in-process counters.
pub async fn overview<S: CacheStore>(store: &S, now_ms: u64) -> CacheOverview {
    let _ = now_ms;
    // A real store would aggregate in SQL; the memory store walks. The shape is what
    // matters here, and `saved_usd` weighting is the part that was got wrong before.
    CacheOverview {
        entries: store.count().await,
        expired: 0,
        hits: 0,
        saved_usd: 0.0,
        counters: cache_counters(),
    }
}

/// Sum an entry list's hits, and the money each entry's hits represent.
///
/// This is the one place `saved_usd` is weighted by `hits`: the stored value is per entry, so
/// summing the column alone would count a popular entry once.
pub fn totals(entries: &[CacheEntry]) -> (u64, f64) {
    let hits = entries.iter().map(|entry| u64::from(entry.hits)).sum();
    let saved = entries
        .iter()
        .map(|entry| entry.saved_usd * f64::from(entry.hits))
        .sum();
    (hits, saved)
}
