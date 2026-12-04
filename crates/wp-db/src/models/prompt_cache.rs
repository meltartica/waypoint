//! `prompt_cache_entries`: a cached answer, keyed by a hash of the request.
//!
//! Exact match only, and only for an explicit `temperature: 0` — a cached answer
//! for a request that asked for sampling would be a lie. `hits` counts how often the
//! entry answered, `saved_usd` is what **one** avoided call would have cost, so the
//! overview multiplies instead of re-pricing every entry on every read.
//!
//! ## `saved_usd` is `NUMERIC(18,10)`, and this crate has no numeric decoder
//!
//! sqlx would need the `bigdecimal` feature to decode `NUMERIC` into a Rust number,
//! and this crate does not compile it in. Rather than introduce a second money type
//! beside the `f64` that `Request.cost`, `ModelPrice.input` and the rest of the
//! gateway already use, the read casts the column: [`SELECT_COLUMNS`] carries
//! `saved_usd::float8`, and a test asserts the cast is still there. Dropping it
//! fails at decode time with a mismatched-type error, which only shows up against a
//! real database — exactly the class of bug a pure test has to catch instead.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// The select list for this table, with `saved_usd` cast to `float8`.
///
/// Every reader of the table uses this constant, so the cast cannot be forgotten in
/// one place and needed in another.
pub const SELECT_COLUMNS: &str = "id, key, model, provider, content, reasoning, tool_calls, \
     finish_reason, usage, prompt_text, hits, saved_usd::float8 AS saved_usd, created_at, \
     last_hit_at, expires_at";

/// One row of `prompt_cache_entries`.
#[derive(Debug, Clone, FromRow)]
pub struct PromptCacheEntryRow {
    /// Row id.
    pub id: String,
    /// SHA-256 of the canonical request projection. Unique: one answer per exact
    /// request.
    pub key: String,
    /// The model that produced the answer.
    pub model: String,
    /// The provider that produced it.
    pub provider: String,
    /// The answer text.
    pub content: String,
    /// Thinking, when the model produced any.
    pub reasoning: Option<String>,
    /// Tool calls the answer carried.
    pub tool_calls: JsonColumn<serde_json::Value>,
    /// Why generation stopped.
    pub finish_reason: String,
    /// Token usage of the cached answer.
    pub usage: JsonColumn<serde_json::Value>,
    /// Truncated prompt text, for display. A cache table is not a transcript.
    pub prompt_text: String,
    /// How often this entry answered. Re-storing must not reset it.
    pub hits: i32,
    /// What one avoided call would have cost. See the module doc for the cast.
    pub saved_usd: f64,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last hit, when the sweep's staleness question is asked.
    pub last_hit_at: Option<NaiveDateTime>,
    /// When the entry stops being served.
    pub expires_at: NaiveDateTime,
}

impl PromptCacheEntryRow {
    /// True when the entry may still answer.
    ///
    /// Takes `now` rather than reading the clock: the expiry decision has to be
    /// testable and reproducible, and a row's own creation time cannot tell you
    /// whether a re-read an hour later is still inside its window.
    #[must_use]
    pub fn is_live(&self, now: NaiveDateTime) -> bool {
        self.expires_at > now
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(expires_at: NaiveDateTime) -> PromptCacheEntryRow {
        PromptCacheEntryRow {
            id: "e1".into(),
            key: "a".repeat(64),
            model: "gpt-4o".into(),
            provider: "openai".into(),
            content: "42".into(),
            reasoning: None,
            tool_calls: JsonColumn::absent(),
            finish_reason: "stop".into(),
            usage: JsonColumn::value_of(serde_json::json!({"inputTokens": 1})),
            prompt_text: "what is the answer".into(),
            hits: 3,
            saved_usd: 0.00042,
            created_at: crate::test_support::epoch(),
            last_hit_at: None,
            expires_at,
        }
    }

    /// The numeric column must be cast in the select list, or decoding a real row
    /// fails with a type mismatch that no pure test would otherwise see.
    #[test]
    fn the_decimal_column_is_read_as_a_float() {
        assert!(
            SELECT_COLUMNS.contains("saved_usd::float8 AS saved_usd"),
            "NUMERIC needs an explicit cast without the bigdecimal feature"
        );
        assert!(!SELECT_COLUMNS.contains(';'), "one select list, not a statement");
    }

    /// Expiry is a comparison against a supplied instant, so it is testable.
    #[test]
    fn an_expired_entry_is_not_live() {
        let now = crate::test_support::epoch();
        assert!(entry(now + chrono::Duration::seconds(60)).is_live(now));
        assert!(!entry(now).is_live(now));
        assert!(!entry(now - chrono::Duration::seconds(1)).is_live(now));
    }
}
