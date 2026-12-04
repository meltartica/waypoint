//! The prompt-cache sweep: the per-replica loop, not the worker's.
//!
//! It belongs to the **API** role because it sweeps *this process's* cache table reads.
//! The table is shared through Postgres, so any replica could delete an expired row —
//! but the loop is about keeping the process that serves cache hits from carrying rows it
//! will never answer for, and a worker has no cache hits by construction.
//!
//! Expiry is not correctness: [`wp_features::cache::lookup`] already refuses an entry past
//! its deadline, so a row that outlives the sweep is a row nobody answers from. The sweep
//! exists so the table does not grow without bound, which means a missed sweep is
//! untidiness rather than a wrong answer.

use std::time::Duration;

use crate::state::AppState;

/// How often the cache is swept, matching the TypeScript's default of thirty minutes.
pub const EVERY: Duration = Duration::from_secs(30 * 60);

/// The first sweep: late enough that it does not compete with the boot's own reads.
pub const FIRST: Duration = Duration::from_secs(600);

/// Sweep once, answering how many rows went.
pub async fn tick(state: &AppState) -> usize {
    let now = state.now_ms().max(0) as u64;
    wp_features::cache::sweep(state.features.cache.as_ref(), now).await
}
