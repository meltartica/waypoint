//! The prompt cache: answer an identical request without paying for it twice.
//!
//! Ported from `services/prompt-cache.ts`. **One layer: exact.** The same request, byte
//! for byte after normalisation, returns the stored answer — the layer that can be
//! trusted unconditionally, so it is the one with no configuration beyond a TTL.
//!
//! A **semantic** layer (a different prompt close enough in embedding space) used to sit
//! behind it and was removed with the embeddings feature: "close enough" is a judgement
//! about the caller's workload that the gateway cannot make for them, and a wrong semantic
//! hit is a confidently wrong answer rather than an error. It is not ported, and the shape
//! here reflects that: [`lookup`] takes a key and returns an answer, with no scoring.
//!
//! ## The four rules, each with a test in this module's files
//!
//! 1. **Exact match only.** The key is a hash of a canonical projection, and every
//!    sampling parameter and tool definition is in it (`cache::key`).
//! 2. **Only an explicit `temperature: 0`**, never `mcp`/`mcp_servers`/`web_search`
//!    (`cache::key`).
//! 3. **An empty answer is never stored** (`cache::store`).
//! 4. **Re-storing must not reset `hits`** (`cache::store`).
//!
//! ## A hit is counted on read, not on completion
//!
//! `record_hit` fires when the answer is served, because the hit is what saved the money
//! whether or not the caller read the whole reply. The counters below exist beside the
//! rows because a hit writes nothing except `hits` — "misses" exist nowhere else, and a
//! hit rate needs both numbers.
//!
//! ## `saved_usd` is per entry
//!
//! The stored cost is what **one** avoided call would have cost, so [`overview`]
//! multiplies by `hits` rather than re-pricing every entry on every read. Summing the
//! column alone would count an entry once however often it answered.


use wp_types::{ChatRequest, ChatResponse, FinishReason, ToolCall, TokenUsage};

pub mod key;
pub mod overview;
pub mod store;

pub use key::{
    cache_key_for, prompt_text_for, projection, CachePolicy, DEFAULT_MAX_ENTRIES, DEFAULT_TTL_MS,
};
pub use overview::{cache_counters, count_hit, count_miss, count_store, overview, totals, CacheCounters, CacheOverview};
pub use store::{answer_is_storable, CacheEntry, CacheStore, MemoryCache, StoreOutcome};

/// One answer served from the cache.
#[derive(Debug, Clone, PartialEq)]
pub struct CachedAnswer {
    /// The answer text.
    pub content: String,
    /// Thinking, when the cached turn had any.
    pub reasoning: Option<String>,
    /// Tool calls the cached answer carried, if any.
    pub tool_calls: Option<Vec<ToolCall>>,
    /// Why the cached generation stopped.
    pub finish_reason: FinishReason,
    /// Usage of the cached answer, so the caller can report it.
    pub usage: TokenUsage,
    /// The provider that produced it.
    pub provider: String,
    /// The model that produced it.
    pub model: String,
    /// The response id it was stored with.
    pub id: String,
}

/// A hit: the answer and the entry that supplied it.
#[derive(Debug, Clone, PartialEq)]
pub struct CacheHit {
    /// The answer to serve.
    pub answer: CachedAnswer,
    /// The entry id, for the log line.
    pub entry_id: String,
}

impl CachedAnswer {
    /// The answer as a `ChatResponse`, which is what a route re-renders.
    ///
    /// `latency_ms` is 0: nothing went upstream, and a cache hit that reported a latency
    /// would corrupt every timing average computed from the request log.
    pub fn into_response(self) -> ChatResponse {
        ChatResponse {
            id: self.id,
            provider: self.provider.parse().unwrap_or(wp_types::ProviderName::Openai),
            model: self.model,
            content: self.content,
            finish_reason: self.finish_reason,
            usage: self.usage,
            latency_ms: 0,
            tool_calls: self.tool_calls,
        }
    }
}

/// Look for an answer. One indexed read on the normalised key.
pub async fn lookup<S: CacheStore>(
    store: &S,
    policy: &CachePolicy,
    key: &str,
    now_ms: u64,
) -> Option<CacheHit> {
    if !policy.enabled {
        return None;
    }
    let entry = store.find(key).await?;
    if !entry.is_live(now_ms) {
        return None;
    }
    // Counted on read rather than on response completion: the hit is what saved the money.
    store.record_hit(key, now_ms).await;
    Some(CacheHit {
        entry_id: entry.key.clone(),
        answer: CachedAnswer {
            content: entry.content,
            reasoning: entry.reasoning,
            tool_calls: entry.tool_calls,
            finish_reason: entry.finish_reason,
            usage: entry.usage,
            provider: entry.provider,
            model: entry.model,
            id: entry.key,
        },
    })
}

/// One write's inputs, bundled so the signature stays four parameters.
#[derive(Debug, Clone, Copy)]
pub struct StoreAnswer<'a> {
    /// The key, from [`cache_key_for`].
    pub key: &'a str,
    /// The request that produced the answer, for the display text.
    pub request: &'a ChatRequest,
    /// The answer itself.
    pub response: &'a ChatResponse,
    /// Now, in milliseconds.
    pub now_ms: u64,
    /// What one avoided call would have cost. The price catalogue is not reachable from
    /// this crate, so the caller supplies it; `0.0` is honest for an unpriced model.
    pub saved_usd: f64,
}

/// Store an answer, unless it is empty.
pub async fn store_answer<S: CacheStore>(
    store: &S,
    policy: &CachePolicy,
    input: StoreAnswer<'_>,
) -> StoreOutcome {
    if !policy.enabled {
        return StoreOutcome::Skipped;
    }
    if !answer_is_storable(&input.response.content, input.response.tool_calls.as_deref()) {
        return StoreOutcome::Skipped;
    }
    let entry = CacheEntry {
        key: input.key.to_owned(),
        model: input.request.model.clone(),
        provider: input.response.provider.to_string(),
        content: input.response.content.clone(),
        reasoning: None,
        tool_calls: input.response.tool_calls.clone(),
        finish_reason: input.response.finish_reason,
        usage: input.response.usage,
        prompt_text: prompt_text_for(input.request).chars().take(500).collect(),
        hits: 0,
        saved_usd: input.saved_usd,
        created_at_ms: input.now_ms,
        last_hit_at_ms: None,
        expires_at_ms: input.now_ms.saturating_add(policy.ttl_ms),
    };
    count_store();
    store.put(entry, policy.max_entries).await
}

/// Drop expired entries.
pub async fn sweep<S: CacheStore>(store: &S, now_ms: u64) -> usize {
    store.sweep(now_ms).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> ChatRequest {
        ChatRequest {
            model: "gpt-4o".into(),
            messages: vec![wp_types::Message {
                role: wp_types::MessageRole::User,
                content: wp_types::MessageContent::Text("what is 2+2".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            temperature: Some(0.0),
            ..ChatRequest::default()
        }
    }

    fn response(content: &str, calls: Option<Vec<ToolCall>>) -> ChatResponse {
        ChatResponse {
            id: "r1".into(),
            provider: wp_types::ProviderName::Openai,
            model: "gpt-4o".into(),
            content: content.into(),
            finish_reason: FinishReason::Stop,
            usage: TokenUsage::new(10, 2),
            latency_ms: 40,
            tool_calls: calls,
        }
    }

    /// **The invariant, part one.** A stored answer is served for the same key, and only
    /// while it is live: an expired entry is a miss, not a stale answer.
    #[tokio::test]
    async fn an_exact_key_is_served_while_it_is_live() {
        let store = MemoryCache::new();
        let policy = CachePolicy::default();
        let key = cache_key_for(&policy, &request()).expect("cacheable");
        store_answer(
            &store,
            &policy,
            StoreAnswer {
                key: &key,
                request: &request(),
                response: &response("4", None),
                now_ms: 1_000,
                saved_usd: 0.0004,
            },
        )
        .await;

        let hit = lookup(&store, &policy, &key, 2_000).await.expect("a hit");
        assert_eq!(hit.answer.content, "4");
        assert_eq!(hit.answer.into_response().latency_ms, 0);
        assert_eq!(store.find(&key).await.unwrap().hits, 1);

        assert!(lookup(&store, &policy, &key, policy.ttl_ms + 1_000).await.is_none());
        // A different key (a different request) is a miss.
        assert!(lookup(&store, &policy, "deadbeef", 2_000).await.is_none());
        // A disabled cache neither reads nor writes.
        let key2 = cache_key_for(&policy, &request()).expect("cacheable");
        assert!(lookup(&store, &CachePolicy::disabled(), &key2, 2_000).await.is_none());
    }

    /// **The invariant, part three.** An empty answer is never stored; a turn that carried
    /// tool calls is, because that is a real turn rather than a failure.
    #[tokio::test]
    async fn an_empty_answer_is_never_stored() {
        let store = MemoryCache::new();
        let policy = CachePolicy::default();
        let key = cache_key_for(&policy, &request()).expect("cacheable");
        let outcome = store_answer(
            &store,
            &policy,
            StoreAnswer {
                key: &key,
                request: &request(),
                response: &response("", None),
                now_ms: 1_000,
                saved_usd: 0.0,
            },
        )
        .await;
        assert_eq!(outcome, StoreOutcome::Skipped);
        assert!(store.find(&key).await.is_none(), "a cached \"\" outlives the cause");

        let call = ToolCall {
            id: "c1".into(),
            name: "read".into(),
            arguments: "{}".into(),
        };
        let outcome = store_answer(
            &store,
            &policy,
            StoreAnswer {
                key: &key,
                request: &request(),
                response: &response("", Some(vec![call])),
                now_ms: 1_000,
                saved_usd: 0.0,
            },
        )
        .await;
        assert_eq!(outcome, StoreOutcome::Inserted);
    }

    /// **The invariant, part four, end to end.** A second store of the same request keeps
    /// the hit count, so the overview's saving stays truthful.
    #[tokio::test]
    async fn re_storing_after_a_hit_keeps_the_count() {
        let store = MemoryCache::new();
        let policy = CachePolicy::default();
        let key = cache_key_for(&policy, &request()).expect("cacheable");
        let answer = response("4", None);
        let request = request();
        store_answer(
            &store,
            &policy,
            StoreAnswer { key: &key, request: &request, response: &answer, now_ms: 1_000, saved_usd: 0.001 },
        )
        .await;
        lookup(&store, &policy, &key, 1_500).await.expect("hit");
        lookup(&store, &policy, &key, 1_600).await.expect("hit");
        store_answer(
            &store,
            &policy,
            StoreAnswer { key: &key, request: &request, response: &answer, now_ms: 1_700, saved_usd: 0.001 },
        )
        .await;

        let entries: Vec<CacheEntry> = vec![store.find(&key).await.expect("still stored")];
        let (hits, saved) = totals(&entries);
        assert_eq!(hits, 2, "a re-store must not zero the count that measures value");
        assert!((saved - 0.002).abs() < 1e-9, "saved is weighted by hits, not summed once");
    }
}
