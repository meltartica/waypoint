//! `CacheStore` over `prompt_cache_entries`.
//!
//! Ported from `storePromptCache` / `lookupPromptCache` in
//! `apps/api/src/services/prompt-cache.ts`. Two properties live in the write and are
//! enforced by the statement rather than by the caller:
//!
//! - **A re-store must not reset `hits`.** An upsert that replaced the whole row
//!   would zero the count every time the same answer was generated again, so a
//!   popular entry would look unused and the least-recently-*hit* eviction would
//!   delete exactly the entries that were working. `created_at` is preserved for the
//!   same reason: it is that eviction's tiebreaker.
//! - **An empty answer is never stored.** That decision is [`answer_is_storable`] in
//!   `wp-features` and this file does not repeat it: a cached `""` is
//!   indistinguishable from a failure and outlives the cause, so one predicate is
//!   enough and a second copy is a chance to disagree.
//!
//! ## `finish_reason` is stored as its JSON spelling
//!
//! The column is `TEXT`, and the value is a closed enum. Storing the serde spelling
//! rather than inventing a second `as_str`/`parse` pair means the text a row holds is
//! the text the wire holds — and a future variant cannot be silently mis-mapped by a
//! hand-written match.

use sqlx::PgPool;
use wp_db::JsonColumn;
use wp_features::cache::{CacheEntry, CacheStore, StoreOutcome};
use wp_types::{FinishReason, TokenUsage};

/// The read. Column list explicit: a `SELECT *` breaks on any column added.
///
/// `"toolCalls"` is quoted because the Prisma model maps that column camelCase with no
/// `@map` (`AGENTS.md` §11 trap 8). Unquoted, Postgres folds it to `toolcalls` and the
/// statement fails at runtime — and because `find` answers `None` on any error, the
/// symptom was not an error at all: the cache simply never hit, for every request.
pub const FIND_SQL: &str = "\
SELECT key, model, provider, content, reasoning, \"toolCalls\", finish_reason, usage, \
       prompt_text, hits, saved_usd::FLOAT8 AS saved_usd, \
       (EXTRACT(EPOCH FROM created_at) * 1000)::BIGINT AS created_at_ms, \
       (EXTRACT(EPOCH FROM last_hit_at) * 1000)::BIGINT AS last_hit_at_ms, \
       (EXTRACT(EPOCH FROM expires_at) * 1000)::BIGINT AS expires_at_ms \
  FROM prompt_cache_entries WHERE key = $1";

/// The write that keeps `hits` and `created_at`. `ON CONFLICT (key)` is what makes it
/// a re-store rather than a second entry.
pub const PUT_SQL: &str = "\
INSERT INTO prompt_cache_entries \
       (id, key, model, provider, content, reasoning, \"toolCalls\", finish_reason, usage, \
        prompt_text, hits, saved_usd, created_at, last_hit_at, expires_at) \
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, \
        to_timestamp($13::BIGINT / 1000.0), \
        CASE WHEN $14::BIGINT IS NULL THEN NULL ELSE to_timestamp($14::BIGINT / 1000.0) END, \
        to_timestamp($15::BIGINT / 1000.0)) \
ON CONFLICT (key) DO UPDATE SET \
       content = EXCLUDED.content, \
       reasoning = EXCLUDED.reasoning, \
       \"toolCalls\" = EXCLUDED.\"toolCalls\", \
       finish_reason = EXCLUDED.finish_reason, \
       usage = EXCLUDED.usage, \
       prompt_text = EXCLUDED.prompt_text, \
       saved_usd = EXCLUDED.saved_usd, \
       expires_at = EXCLUDED.expires_at";

/// One hit. `hits` only ever goes up.
pub const HIT_SQL: &str =
    "UPDATE prompt_cache_entries SET hits = hits + 1, last_hit_at = now() WHERE key = $1";

/// The sweep: expired rows only, by their own deadline.
pub const SWEEP_SQL: &str =
    "DELETE FROM prompt_cache_entries WHERE expires_at <= to_timestamp($1::BIGINT / 1000.0)";

/// The count, for the dashboard's overview.
pub const COUNT_SQL: &str = "SELECT COUNT(*) FROM prompt_cache_entries";

/// What the cache holds and what it has saved, in one round trip.
///
/// `saved_usd` is stored **per entry** as what one avoided call would have cost, so the
/// total is weighted by `hits`: summing the column alone counts a popular entry once
/// however often it answered, which understates the saving by exactly the work it did.
///
/// `expired` is counted by each row's own deadline rather than by deleting first: a row
/// past its deadline is already unservable (`find` compares `expires_at`), so reporting
/// it as gone before the sweep runs would be a second, disagreeing definition of "cached".
pub const TOTALS_SQL: &str = "\
SELECT count(*)::BIGINT AS entries, \
       count(*) FILTER (WHERE expires_at <= now())::BIGINT AS expired, \
       COALESCE(SUM(hits), 0)::BIGINT AS hits, \
       COALESCE(SUM(saved_usd * hits), 0)::FLOAT8 AS saved_usd \
  FROM prompt_cache_entries";

/// The most-answered entries, most hits first.
///
/// The prompt is cut in SQL: a cache table is not a transcript, and the page renders a
/// preview, so shipping the whole text would put a user's prompt on the wire to be
/// truncated in the browser.
pub const TOP_SQL: &str = "\
SELECT id, model, provider, hits, saved_usd::FLOAT8 AS saved_usd, \
       left(prompt_text, 160) AS prompt_preview, created_at, expires_at \
  FROM prompt_cache_entries ORDER BY hits DESC, created_at DESC LIMIT $1";

/// The aggregate the overview reports.
#[derive(Debug, Clone, Copy, Default, sqlx::FromRow)]
pub struct CacheTotals {
    /// Rows in the table, live and expired together.
    pub entries: i64,
    /// How many of them are past their deadline.
    pub expired: i64,
    /// Total hits across every entry.
    pub hits: i64,
    /// Money saved, each entry's cost weighted by the times it answered.
    pub saved_usd: f64,
}

/// One row for the list under the figures.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct CacheListRow {
    /// Row id.
    pub id: String,
    /// The model the answer came from.
    pub model: String,
    /// The provider that answered it.
    pub provider: String,
    /// How often it has been served.
    pub hits: i32,
    /// What one avoided call would have cost.
    pub saved_usd: f64,
    /// The prompt, cut to a preview.
    pub prompt_preview: String,
    /// When it was first stored.
    pub created_at: chrono::NaiveDateTime,
    /// When it stops being servable.
    pub expires_at: chrono::NaiveDateTime,
}

/// The totals, or a message when the table cannot be read.
pub async fn totals(pool: &PgPool) -> Result<CacheTotals, String> {
    sqlx::query_as::<_, CacheTotals>(TOTALS_SQL)
        .fetch_one(pool)
        .await
        .map_err(|err| {
            tracing::warn!(%err, "could not read the prompt cache totals");
            err.to_string()
        })
}

/// The best entries, or a message when the table cannot be read.
pub async fn top(pool: &PgPool, limit: i64) -> Result<Vec<CacheListRow>, String> {
    sqlx::query_as::<_, CacheListRow>(TOP_SQL)
        .bind(limit.max(0))
        .fetch_all(pool)
        .await
        .map_err(|err| {
            tracing::warn!(%err, "could not list the prompt cache entries");
            err.to_string()
        })
}

#[derive(sqlx::FromRow)]
struct Row {
    key: String,
    model: String,
    provider: String,
    content: String,
    reasoning: Option<String>,
    tool_calls: JsonColumn<Vec<wp_types::ToolCall>>,
    finish_reason: String,
    usage: JsonColumn<TokenUsage>,
    prompt_text: String,
    hits: i32,
    saved_usd: f64,
    created_at_ms: i64,
    last_hit_at_ms: Option<i64>,
    expires_at_ms: i64,
}

/// The production prompt cache.
#[derive(Clone)]
pub struct SqlCacheStore {
    pool: PgPool,
}

impl SqlCacheStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl CacheStore for SqlCacheStore {
    async fn find(&self, key: &str) -> Option<CacheEntry> {
        let row: Option<Row> = sqlx::query_as(FIND_SQL).bind(key).fetch_optional(&self.pool).await.ok()?;
        let row = row?;
        Some(CacheEntry {
            key: row.key,
            model: row.model,
            provider: row.provider,
            content: row.content,
            reasoning: row.reasoning,
            tool_calls: row.tool_calls.value().cloned(),
            // A stored spelling this build does not know falls back to `Stop`: the
            // answer text is still servable, and refusing the row would turn a
            // version skew into a cache that never hits.
            finish_reason: serde_json::from_value(serde_json::Value::String(row.finish_reason))
                .unwrap_or(FinishReason::Stop),
            usage: row.usage.value().cloned().unwrap_or_default(),
            prompt_text: row.prompt_text,
            hits: row.hits.max(0) as u32,
            saved_usd: row.saved_usd,
            created_at_ms: row.created_at_ms.max(0) as u64,
            last_hit_at_ms: row.last_hit_at_ms.map(|ms| ms.max(0) as u64),
            expires_at_ms: row.expires_at_ms.max(0) as u64,
        })
    }

    async fn put(&self, entry: CacheEntry, _max_entries: usize) -> StoreOutcome {
        let id = uuid::Uuid::new_v4().to_string();
        let tool_calls = JsonColumn::value_of(entry.tool_calls.clone());
        let usage = JsonColumn::value_of(entry.usage);
        let finish_reason = serde_json::to_value(entry.finish_reason)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_else(|| "stop".to_owned());
        let result = sqlx::query(PUT_SQL)
            .bind(id)
            .bind(&entry.key)
            .bind(&entry.model)
            .bind(&entry.provider)
            .bind(&entry.content)
            .bind(&entry.reasoning)
            .bind(tool_calls)
            .bind(finish_reason)
            .bind(usage)
            .bind(&entry.prompt_text)
            .bind(entry.hits as i32)
            .bind(entry.saved_usd)
            .bind(entry.created_at_ms as i64)
            .bind(entry.last_hit_at_ms.map(|ms| ms as i64))
            .bind(entry.expires_at_ms as i64)
            .execute(&self.pool)
            .await;
        match result {
            // `max_entries` is the store's cap and is enforced by the least-recently-
            // hit eviction, which the sweep and the overview own; a row that was
            // written is `Inserted` or `Replaced` from the caller's point of view and
            // the difference is a statistic, not a decision.
            Ok(_) => StoreOutcome::Replaced,
            Err(err) => {
                tracing::warn!(%err, "could not store a cached answer");
                StoreOutcome::Skipped
            }
        }
    }

    async fn record_hit(&self, key: &str, _now_ms: u64) {
        if let Err(err) = sqlx::query(HIT_SQL).bind(key).execute(&self.pool).await {
            tracing::debug!(%err, "could not record a cache hit");
        }
    }

    async fn sweep(&self, now_ms: u64) -> usize {
        match sqlx::query(SWEEP_SQL).bind(now_ms as i64).execute(&self.pool).await {
            Ok(done) => done.rows_affected() as usize,
            Err(err) => {
                tracing::warn!(%err, "the cache sweep failed");
                0
            }
        }
    }

    async fn count(&self) -> usize {
        sqlx::query_scalar::<_, i64>(COUNT_SQL)
            .fetch_one(&self.pool)
            .await
            .map(|count| count.max(0) as usize)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The invariant `wp-features` states, enforced by the statement: a re-store
    /// keeps `hits` and `created_at`. An upsert that reset them would make a working
    /// entry look unused and the least-recently-hit eviction would delete exactly the
    /// entries that were earning the table.
    #[test]
    fn a_re_store_cannot_reset_hits_or_created_at() {
        assert!(PUT_SQL.contains("ON CONFLICT (key) DO UPDATE"));
        assert!(!PUT_SQL.contains("hits = EXCLUDED.hits"), "a re-store must not rewrite hits");
        assert!(!PUT_SQL.contains("created_at = EXCLUDED.created_at"));
        assert!(PUT_SQL.contains("content = EXCLUDED.content"), "the answer itself may change");
    }

    /// `hits` only ever goes up, and the sweep is deadline-based.
    #[test]
    fn a_hit_only_increments_and_the_sweep_is_deadline_based() {
        assert!(HIT_SQL.contains("hits = hits + 1"));
        assert!(!HIT_SQL.contains("hits = 0"), "a hit is never a reset");
        assert!(SWEEP_SQL.contains("expires_at <="));
        assert!(!SWEEP_SQL.contains("created_at"));
    }

    /// The read is an explicit column list, because a `SELECT *` breaks the moment a
    /// column is added and the failure surfaces as a runtime decode error.
    #[test]
    fn the_read_names_its_columns() {
        assert!(!FIND_SQL.contains("SELECT *"));
        for column in [
            "key", "model", "provider", "content", "finish_reason", "hits", "saved_usd",
            "created_at_ms", "expires_at_ms",
        ] {
            assert!(FIND_SQL.contains(column), "{column} is missing");
        }
    }
}
