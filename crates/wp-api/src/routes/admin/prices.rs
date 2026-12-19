//! `/prices` — the models.dev snapshot the dashboard's **Refresh prices** button rebuilds.
//!
//! Ported from `apps/api/src/routes/prices.ts`. Two routes, and they are deliberately
//! not symmetric:
//!
//! - `GET /prices` needs a session and **no permission**: it reports how much of the
//!   snapshot is populated, which is diagnostic information every account can already
//!   infer from the model picker being empty.
//! - `POST /prices/sync` needs `prices.sync`. It rewrites pricing state that every
//!   user's cost depends on, so it is not something a viewer should be able to trigger
//!   on a whim — but it is an operational action, not an access change, which is why an
//!   operator holds it and an administrator is not required.
//!
//! ## A manual sync ignores `prices.syncIntervalHours`
//!
//! The interval bounds the **automatic** refresh
//! ([`wp_admin::pricing::refresh_if_stale`]); pressing the button is the operator
//! saying "fetch now". Routing the button through the interval would answer `NotDue`
//! for the next twenty-three hours, which is the one answer that makes the button
//! pointless: the operator pressed it because they believe the snapshot is stale, and
//! a control that silently declines to do its job is the bug class `AGENTS.md` opens
//! with. `interval = 0` therefore still disables the timer while leaving this route
//! free to fetch — it is a fetch somebody asked for.
//!
//! ## Every failure is `502 SYNC_FAILED`
//!
//! The status the TypeScript used, for every throw. There is one case, and it is
//! worth naming: a database that cannot take the write is a 502 rather than a 500
//! because from the caller's side the snapshot refresh is an operation on a
//! dependency, and retrying it is the right response either way. The message carries
//! the reason ([`wp_admin::Error`]'s own text, or the database's) and never a
//! credential — the only value any of these paths handles is a public price.
//!
//! ## What is deliberately not here
//!
//! No pruning. The TypeScript never deleted a row either, and for a reason worth
//! keeping: the table holds three provenances (`models.dev`, `provider`,
//! `models.dev:alias`) and a prune that dropped everything the payload no longer
//! lists would delete the two the payload never produces — after which a model whose
//! only row came from provider metadata becomes unnameable, and an unnameable model is
//! not routable (`AGENTS.md` §9 trap 9). A stale row costs nothing; a deleted one costs
//! a model.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use wp_admin::pricing::{parse_catalog, CatalogSource, Coverage, ParsedCatalog};

use crate::error::ApiError;
use crate::routes::admin::gate::{PricesSync, Who};
use crate::routes::admin::respond::{iso, ok, Reply};
use crate::state::AppState;
use crate::wiring::catalog_source::HttpCatalogSource;
use crate::wiring::price_store;

/// `/prices` — the snapshot's state, and its refresh.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/prices", get(list))
        .route("/prices/sync", post(sync))
}

/// How many rows the snapshot holds, and how they split across billing providers.
///
/// The `_count._all` nesting is Prisma's `groupBy` shape, kept on purpose: the
/// dashboard already reads it, and a port that renamed a field would break a page it
/// has no other way to notice.
async fn list(_: Who, State(state): State<Arc<AppState>>) -> Reply {
    let pool = &state.infra.pool;
    let total = price_store::total(pool).await.map_err(refused)?;
    let counts = price_store::by_provider(pool).await.map_err(refused)?;
    let by_provider: Vec<Value> = counts
        .iter()
        .map(|count| {
            json!({
                "provider": count.provider,
                "_count": { "_all": count.models },
            })
        })
        .collect();
    Ok(ok(json!({ "total": total, "byProvider": by_provider })))
}

/// Fetch models.dev, write it, and report what came back.
async fn sync(_: PricesSync, State(state): State<Arc<AppState>>) -> Reply {
    let payload = HttpCatalogSource::new().fetch().await.map_err(failed)?;
    let parsed = parse_catalog(&payload);
    let synced_at = chrono::Utc::now().naive_utc();
    let written = price_store::write(&state.infra.pool, &parsed.rows, synced_at)
        .await
        .map_err(refused)?;
    state.admin.prices.invalidate().await;
    Ok(ok(report(&payload, &parsed, written, synced_at)))
}

/// The TypeScript's `SyncReport`, field for field.
///
/// `pricedModels` is the count the parse produced, `upserted` the count the write
/// confirmed. They are equal on a successful refresh and the report keeps both because
/// they answer different questions: what the payload priced, and what reached the
/// table. A refresh that parsed 452 rows and upserted none is a different incident from
/// one that parsed none.
fn report(
    payload: &Value,
    parsed: &ParsedCatalog,
    written: usize,
    synced_at: chrono::NaiveDateTime,
) -> Value {
    let coverage: Vec<Value> = parsed.coverage.iter().map(coverage_of).collect();
    json!({
        "fetchedProviders": price_store::payload_providers(payload),
        "fetchedModels": parsed.fetched_models,
        "pricedModels": parsed.rows.len(),
        "skippedUnpriced": parsed.skipped_unpriced,
        "upserted": written,
        "coverage": coverage,
        "syncedAt": iso(synced_at),
    })
}

/// One Waypoint provider's slice of the payload.
///
/// `modelsDev: null` is real information and not a missing value: it means the provider
/// has no catalogue entry at all (the undocumented DeepSeek web API), so every request
/// through it is recorded unpriced rather than guessed.
fn coverage_of(entry: &Coverage) -> Value {
    json!({
        "waypoint": entry.provider.as_str(),
        "modelsDev": entry.billing,
        "models": entry.models,
    })
}

/// A fetch that failed: upstream's business, so the reason travels and the code does not.
fn failed(err: wp_admin::Error) -> ApiError {
    ApiError::new(502, "SYNC_FAILED", err.to_string())
}

/// A snapshot read or write that failed. Same status as [`failed`] — see the module doc.
fn refused(reason: String) -> ApiError {
    ApiError::new(502, "SYNC_FAILED", reason)
}
