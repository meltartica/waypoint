//! Where a cached answer lives, and the two write rules that are properties of storage.
//!
//! `prompt_cache_entries` in Postgres is the production store; [`MemoryCache`] is the
//! same contract in memory, which is what makes the two rules below testable without a
//! database:
//!
//! - **Re-storing must not reset `hits`.** `hits` measures an entry's value — it is what
//!   the overview multiplies `saved_usd` by and what the operator reads to decide whether
//!   the cache is earning its table. An upsert that replaced the whole row would zero the
//!   count every time the same answer was generated again, so a popular entry would look
//!   unused and the least-recently-*hit* eviction would delete exactly the entries that
//!   were working. `created_at` is preserved for the same reason: it is the tiebreaker in
//!   that eviction.
//! - **An empty answer is never stored.** A cached `""` is indistinguishable from a
//!   failure and outlives the cause: the caller keeps receiving an empty reply long after
//!   whatever produced it was fixed, and no request reaches the provider that would
//!   replace it. [`answer_is_storable`] is the single predicate.
//!
//! Eviction is least-recently-**hit**, not least-recently-created: an entry that keeps
//! answering is worth more than one that was merely stored recently.

use wp_types::{FinishReason, ToolCall, TokenUsage};

/// The outcome of one write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreOutcome {
    /// A new entry.
    Inserted,
    /// An existing entry, whose `hits` and `created_at` survived.
    Replaced,
    /// Nothing was written: the answer was empty, or the cache is off.
    Skipped,
}

/// One cached answer, as storage holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct CacheEntry {
    /// SHA-256 of the canonical request projection.
    pub key: String,
    /// The model that produced the answer.
    pub model: String,
    /// The provider that produced it.
    pub provider: String,
    /// The answer text. Never empty: see [`answer_is_storable`].
    pub content: String,
    /// Thinking, when the model produced any.
    pub reasoning: Option<String>,
    /// Tool calls the answer carried.
    pub tool_calls: Option<Vec<ToolCall>>,
    /// Why generation stopped.
    pub finish_reason: FinishReason,
    /// Usage of the cached answer.
    pub usage: TokenUsage,
    /// Truncated prompt text, for display. A cache table is not a transcript.
    pub prompt_text: String,
    /// How often this entry answered. **Preserved across a re-store.**
    pub hits: u32,
    /// What one avoided call would have cost, so the overview multiplies by `hits`.
    pub saved_usd: f64,
    /// Creation time, in milliseconds. Preserved across a re-store.
    pub created_at_ms: u64,
    /// Last hit, or `None` for an entry that has never answered.
    pub last_hit_at_ms: Option<u64>,
    /// When the entry stops being served.
    pub expires_at_ms: u64,
}

impl CacheEntry {
    /// True when the entry may still answer.
    ///
    /// Takes `now` rather than reading the clock: the expiry decision has to be
    /// reproducible, and a row cannot tell you whether a re-read an hour later is still
    /// inside its window.
    pub const fn is_live(&self, now_ms: u64) -> bool {
        self.expires_at_ms > now_ms
    }
}

/// Whether an answer is worth serving later.
///
/// An empty body with no tool calls is a failure that would be replayed forever; an empty
/// body **with** tool calls is a legitimate turn (the model asked to call something), and
/// refusing it would make the cache miss on exactly the requests the loop repeats.
pub fn answer_is_storable(content: &str, tool_calls: Option<&[ToolCall]>) -> bool {
    !content.is_empty() || tool_calls.is_some_and(|calls| !calls.is_empty())
}

/// The three reads and two writes a cache needs.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait CacheStore {
    /// The entry for a key, live or expired. The caller decides liveness.
    async fn find(&self, key: &str) -> Option<CacheEntry>;

    /// Write an entry, keeping `hits` and `created_at_ms` when the key already exists.
    ///
    /// `max_entries` is the cap: the store evicts the least-recently-hit entry when
    /// inserting at capacity.
    async fn put(&self, entry: CacheEntry, max_entries: usize) -> StoreOutcome;

    /// Count one hit.
    async fn record_hit(&self, key: &str, now_ms: u64);

    /// Drop expired entries and report how many went.
    async fn sweep(&self, now_ms: u64) -> usize;

    /// How many entries the store holds. (`count`, not `len`: a trait with a `len` invites an
    /// `is_empty` sibling that no caller here needs.)
    async fn count(&self) -> usize;
}

/// The in-memory store: production's contract, without a database.
#[derive(Debug, Default)]
pub struct MemoryCache {
    entries: std::sync::Mutex<std::collections::BTreeMap<String, CacheEntry>>,
}

impl MemoryCache {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }
}

impl CacheStore for MemoryCache {
    async fn find(&self, key: &str) -> Option<CacheEntry> {
        self.entries.lock().expect("cache lock").get(key).cloned()
    }

    async fn put(&self, entry: CacheEntry, max_entries: usize) -> StoreOutcome {
        let mut entries = self.entries.lock().expect("cache lock");
        if let Some(existing) = entries.get_mut(&entry.key) {
            // The two fields that measure an entry's value survive the write.
            let hits = existing.hits;
            let created_at_ms = existing.created_at_ms;
            let last_hit_at_ms = existing.last_hit_at_ms;
            *existing = entry;
            existing.hits = hits;
            existing.created_at_ms = created_at_ms;
            existing.last_hit_at_ms = last_hit_at_ms;
            return StoreOutcome::Replaced;
        }
        if max_entries > 0 && entries.len() >= max_entries {
            evict_least_recently_hit(&mut entries);
        }
        entries.insert(entry.key.clone(), entry);
        StoreOutcome::Inserted
    }

    async fn record_hit(&self, key: &str, now_ms: u64) {
        if let Some(entry) = self.entries.lock().expect("cache lock").get_mut(key) {
            entry.hits = entry.hits.saturating_add(1);
            entry.last_hit_at_ms = Some(now_ms);
        }
    }

    async fn sweep(&self, now_ms: u64) -> usize {
        let mut entries = self.entries.lock().expect("cache lock");
        let before = entries.len();
        entries.retain(|_, entry| entry.is_live(now_ms));
        before - entries.len()
    }

    async fn count(&self) -> usize {
        self.entries.lock().expect("cache lock").len()
    }
}

/// Drop the entry that answered longest ago, falling back to the oldest creation.
fn evict_least_recently_hit(entries: &mut std::collections::BTreeMap<String, CacheEntry>) {
    let victim = entries
        .iter()
        .min_by_key(|(_, entry)| (entry.last_hit_at_ms.unwrap_or(0), entry.created_at_ms))
        .map(|(key, _)| key.clone());
    if let Some(key) = victim {
        entries.remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(key: &str, content: &str, expires_at_ms: u64) -> CacheEntry {
        CacheEntry {
            key: key.into(),
            model: "gpt-4o".into(),
            provider: "openai".into(),
            content: content.into(),
            reasoning: None,
            tool_calls: None,
            finish_reason: FinishReason::Stop,
            usage: TokenUsage::new(1, 1),
            prompt_text: "ask".into(),
            hits: 0,
            saved_usd: 0.0004,
            created_at_ms: 1_000,
            last_hit_at_ms: None,
            expires_at_ms,
        }
    }

    /// **The invariant.** Re-storing keeps `hits` and `created_at`, so a popular entry does
    /// not look unused and LRU eviction cannot delete the entries that work.
    #[tokio::test]
    async fn re_storing_does_not_reset_hits() {
        let store = MemoryCache::new();
        assert_eq!(
            store.put(entry("k", "42", 10_000), 10).await,
            StoreOutcome::Inserted
        );
        store.record_hit("k", 2_000).await;
        store.record_hit("k", 3_000).await;
        assert_eq!(store.find("k").await.unwrap().hits, 2);

        assert_eq!(
            store.put(entry("k", "42 again", 20_000), 10).await,
            StoreOutcome::Replaced
        );
        let stored = store.find("k").await.unwrap();
        assert_eq!(stored.hits, 2, "the hit count is the entry's value");
        assert_eq!(stored.created_at_ms, 1_000, "creation survives too");
        assert_eq!(stored.content, "42 again", "but the answer is refreshed");
        assert_eq!(stored.expires_at_ms, 20_000);
    }

    /// An empty body is storable only when it carries tool calls, which is a legitimate
    /// turn rather than a failure.
    #[test]
    fn an_empty_answer_is_storable_only_with_tool_calls() {
        assert!(!answer_is_storable("", None));
        assert!(!answer_is_storable("", Some(&[])));
        assert!(answer_is_storable("42", None));
        let call = ToolCall {
            id: "c1".into(),
            name: "read".into(),
            arguments: "{}".into(),
        };
        assert!(answer_is_storable("", Some(&[call])));
    }

    /// Liveness is a comparison against a supplied instant, and sweeping drops only the
    /// entries that expired.
    #[tokio::test]
    async fn expiry_is_a_comparison_and_the_sweep_drops_only_expired_rows() {
        let store = MemoryCache::new();
        store.put(entry("live", "a", 5_000), 10).await;
        store.put(entry("dead", "b", 1_000), 10).await;
        assert!(store.find("live").await.unwrap().is_live(1_000));
        assert!(!store.find("dead").await.unwrap().is_live(1_000));
        assert_eq!(store.sweep(2_000).await, 1);
        assert_eq!(store.count().await, 1);
    }

    /// At capacity the entry that answered longest ago goes first, and the cap is honoured.
    #[tokio::test]
    async fn eviction_targets_the_least_recently_hit_entry() {
        let store = MemoryCache::new();
        store.put(entry("a", "1", 10_000), 2).await;
        store.put(entry("b", "2", 10_000), 2).await;
        store.record_hit("a", 9_000).await;
        // "b" has never been hit, so it is the victim even though it is newer.
        assert_eq!(
            store.put(entry("c", "3", 10_000), 2).await,
            StoreOutcome::Inserted
        );
        assert_eq!(store.count().await, 2);
        assert!(store.find("b").await.is_none());
        assert!(store.find("a").await.is_some());
    }
}
