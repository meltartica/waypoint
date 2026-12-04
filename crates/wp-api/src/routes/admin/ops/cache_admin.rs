//! The prompt-cache page and its two controls, split out of `usage.rs` on a line budget.
//!
//! ## The saving is weighted by `hits`
//!
//! `saved_usd` is stored **per entry**: what one avoided call would have cost. Multiplying by
//! the entry's hits is what makes the number mean "what this cache saved", and summing the
//! column alone would count a popular entry once however often it answered.
//!
//! ## The policy reported is the policy enforced
//!
//! `ttlMs` and `maxEntries` come from [`wp_features::cache::CachePolicy::default`] because that
//! is what the request path uses — there is no registry setting for a cache policy. Reporting a
//! stored value the gateway does not read would be a number on screen that describes nothing.

use std::sync::Arc;

use axum::extract::State;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::routes::admin::gate::{SettingsManage, UsageView};
use crate::routes::admin::respond::{iso_opt, ok, Reply};
use crate::state::AppState;

/// How many entries the page lists. A prompt cache is not a browsing surface: the table is
/// there to show what the figures are made of, not to page through.
const CACHE_LIST_LIMIT: i64 = 50;

/// What the cache holds and what it has saved, with the process counters beside it.
/// The cache page: the store's own figures, the policy in force, and the best entries.
///
/// The policy comes from [`wp_features::cache::CachePolicy::default`] because that is
/// what the request path uses — there is no registry setting for it. Reporting a stored
/// value the gateway does not read would be the "control with no reader" bug in
/// reverse: a number on screen that describes nothing.
///
/// `entriesList` is part of the payload rather than a second endpoint because the page
/// renders the figures and the table together, and a second request would let them
/// describe two different moments.
pub(crate) async fn cache_overview(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    let policy = wp_features::cache::CachePolicy::default();
    let totals = crate::wiring::cache_store::totals(&state.infra.pool)
        .await
        .map_err(|detail| ApiError::unavailable("CACHE_UNREADABLE", detail))?;
    let listing = crate::wiring::cache_store::top(&state.infra.pool, CACHE_LIST_LIMIT)
        .await
        .map_err(|detail| ApiError::unavailable("CACHE_UNREADABLE", detail))?;
    let counters = wp_features::cache::cache_counters();
    let entries: Vec<Value> = listing
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id,
                "model": row.model,
                "provider": row.provider,
                "hits": row.hits,
                "savedUsd": row.saved_usd,
                "promptPreview": row.prompt_preview,
                "createdAt": iso_opt(Some(row.created_at)),
                "expiresAt": iso_opt(Some(row.expires_at)),
            })
        })
        .collect();
    Ok(ok(json!({
        "enabled": policy.enabled,
        "ttlMs": policy.ttl_ms,
        "maxEntries": policy.max_entries,
        // Live and expired entries together, as the store counts them.
        "entries": totals.entries,
        "expired": totals.expired,
        "hits": totals.hits,
        "savedUsd": totals.saved_usd,
        "counters": {
            "exact": counters.exact,
            "misses": counters.misses,
            "stored": counters.stored,
        },
        "entriesList": entries,
    })))
}

pub(crate) async fn cache_purge(who: SettingsManage, State(state): State<Arc<AppState>>) -> Reply {
    let removed = sqlx::query("DELETE FROM prompt_cache_entries")
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    Ok(who.acted(ok(json!({"removed": removed}))))
}

pub(crate) async fn cache_sweep(who: SettingsManage, State(state): State<Arc<AppState>>) -> Reply {
    let removed = wp_features::cache::sweep(state.features.cache.as_ref(), state.now_ms() as u64)
        .await;
    Ok(who.acted(ok(json!({"removed": removed}))))
}

