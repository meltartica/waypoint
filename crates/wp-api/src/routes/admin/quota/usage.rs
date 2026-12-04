//! What this gateway served, per provider, over all time — the second list `/quota` answers.
//!
//! Split out of `mod.rs` because the two questions the page asks are genuinely different.
//! `accounts` is what a *provider* says is left, per account, and costs a network call each.
//! This is what *Waypoint* served, per provider, from one `requests` aggregate. A provider
//! with no remaining-allowance API has no answer to the first question, so this is the only
//! truthful number the page can show it — which is why the card's `reason` says "see usage
//! below" rather than "unavailable" and stopping there.
//!
//! The table is **seeded** with every provider this build knows, at zero. Building it from
//! the `requests` rows alone would omit a provider an operator configured but never used,
//! and an absent row reads as "this provider was removed" — a different and wrong claim.

use std::collections::BTreeMap;

use serde_json::{json, Value};
use wp_admin::quota::provider::has_meter;
use wp_types::ProviderName;

/// `coalesce` on every sum, because a provider with no priced request has `sum(cost)` = NULL
/// and a NULL cost renders as an empty cell rather than as `$0.00`.
pub(super) const USAGE_SQL: &str = "SELECT provider, \
        count(*)::int8 AS requests, \
        coalesce(sum(input_tokens), 0)::int8 AS input_tokens, \
        coalesce(sum(output_tokens), 0)::int8 AS output_tokens, \
        coalesce(sum(cache_read_tokens), 0)::int8 AS cache_read_tokens, \
        coalesce(sum(cache_write_tokens), 0)::int8 AS cache_write_tokens, \
        coalesce(sum(cost), 0)::float8 AS cost, \
        count(*) FILTER (WHERE unpriced)::int8 AS unpriced_requests \
    FROM requests GROUP BY provider ORDER BY provider ASC";

/// One provider's lifetime aggregate.
///
/// `int8` rather than `int4`: OpenCode Zen alone has 77M cached input tokens in this
/// instance, and a `sum()` of an `int4` column is `int8` in Postgres anyway — declaring it
/// `i32` would fail to decode at runtime, not at compile time.
#[derive(sqlx::FromRow)]
pub(super) struct UsageRow {
    pub(super) provider: String,
    pub(super) requests: i64,
    pub(super) input_tokens: i64,
    pub(super) output_tokens: i64,
    pub(super) cache_read_tokens: i64,
    pub(super) cache_write_tokens: i64,
    pub(super) cost: f64,
    pub(super) unpriced_requests: i64,
}

/// The usage table: every provider the gateway knows, at zero if it has served nothing.
pub(super) fn usage_json(rows: Vec<UsageRow>) -> Vec<Value> {
    let mut by_provider: BTreeMap<String, Value> = ProviderName::ALL
        .iter()
        .map(|provider| {
            (
                provider.as_str().to_owned(),
                json!({
                    "provider": provider.as_str(),
                    "requests": 0,
                    "inputTokens": 0,
                    "outputTokens": 0,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                    "cost": 0.0,
                    "unpricedRequests": 0,
                }),
            )
        })
        .collect();
    for row in rows {
        // An id this build no longer registers still shows its spend: the rows are history,
        // and `requests` keeps ids from accounts and releases that have since been retired.
        by_provider.insert(
            row.provider.clone(),
            json!({
                "provider": row.provider,
                "requests": row.requests,
                "inputTokens": row.input_tokens,
                "outputTokens": row.output_tokens,
                "cacheReadTokens": row.cache_read_tokens,
                "cacheWriteTokens": row.cache_write_tokens,
                "cost": row.cost,
                "unpricedRequests": row.unpriced_requests,
            }),
        );
    }
    by_provider.into_values().collect()
}

/// The providers whose meter this gateway can actually read, asked of the specs.
///
/// Sent rather than hardcoded in the page so the empty state cannot name a provider the
/// gateway stopped reading, or omit one it started reading.
pub(super) fn metered() -> Vec<&'static str> {
    ProviderName::ALL
        .iter()
        .copied()
        .filter(|provider| has_meter(*provider))
        .map(ProviderName::as_str)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(provider: &str, requests: i64) -> UsageRow {
        UsageRow {
            provider: provider.to_owned(),
            requests,
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost: 0.5,
            unpriced_requests: 1,
        }
    }

    /// The table is seeded with every provider the gateway knows, at zero, so an account
    /// that has never served a request still has a row. Omitting it reads as "removed".
    #[test]
    fn every_known_provider_has_a_usage_row_even_at_zero() {
        let rows = usage_json(Vec::new());
        assert_eq!(rows.len(), ProviderName::ALL.len());
        assert!(rows.iter().all(|row| row["requests"] == json!(0)));
        assert!(rows
            .iter()
            .any(|row| row["provider"] == json!("opencode_zen")));
    }

    /// A provider with spend replaces its seeded zero rather than appearing twice, and a
    /// provider id this build no longer registers still shows its historical spend.
    #[test]
    fn a_provider_with_spend_replaces_its_zero_and_an_unknown_one_is_kept() {
        let rows = usage_json(vec![row("groq", 7), row("retired_provider", 3)]);
        let groq: Vec<&Value> = rows
            .iter()
            .filter(|row| row["provider"] == json!("groq"))
            .collect();
        assert_eq!(groq.len(), 1, "one row per provider");
        assert_eq!(groq[0]["requests"], json!(7));
        assert_eq!(groq[0]["cost"], json!(0.5));
        assert_eq!(groq[0]["unpricedRequests"], json!(1));
        assert!(
            rows.iter()
                .any(|row| row["provider"] == json!("retired_provider")),
            "history outlives the provider registry"
        );
    }

    /// The empty state names the metered providers, so the list must be the specs' answer
    /// and not a second hand-written one that goes stale.
    #[test]
    fn the_metered_list_is_the_specs_answer() {
        let metered = metered();
        assert!(metered.contains(&"codex"));
        assert!(metered.contains(&"github_copilot"));
        assert!(metered.contains(&"opencode_go"));
        assert!(!metered.contains(&"opencode_zen"));
        assert!(!metered.contains(&"openai"));
    }

    /// The aggregate is one statement over `requests`, so the camelCase-free column list is
    /// the only thing tying it to the schema; a rename must be a test failure here.
    #[test]
    fn the_aggregate_names_the_columns_that_exist() {
        for column in [
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
            "unpriced",
        ] {
            assert!(USAGE_SQL.contains(column), "{column} is part of the aggregate");
        }
        assert!(!USAGE_SQL.contains("created_at"), "usage is all time");
    }
}
