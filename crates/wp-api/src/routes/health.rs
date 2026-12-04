//! The two endpoints whose shape is pinned, and the split between them.
//!
//! `/healthz` is **liveness**: no database, no writes, no history. Docker polls it every fifteen
//! seconds, and the TS version did three expensive things per call - a `SELECT 1`, an `INSERT`,
//! and a read of every row written in the last 90 days (31,898 rows on the measured instance,
//! growing by 5,760 a day) - on the same pool that serves chat.
//!
//! `/health` is the **public page**: a database ping, the throttled sample that keeps the history
//! fed, the two page probes, and the 90-day history drawn as bars
//! (see `crate::wiring::health_history` and `crate::wiring::page_probe`).
//!
//! ## The history is the page, so the page cannot be answered without it
//!
//! `apps/web/src/pages/Health.tsx` maps over `services.api.history` and
//! `services.database.history`. Those arrays used to be absent here, and an absent array does
//! not blank a bar: `history.filter` throws and the whole route unmounts. An unreadable history
//! therefore answers 90 `"unknown"` days rather than omitting the field - the page must render
//! the outage it is being opened to describe.
//!
//! ## Console and chat are separate columns, because they are separate documents
//!
//! `/console` and `/chat` are served from different bundles, so one can be broken while the
//! other and the API are fine. A single "site" badge would report a working chat as green
//! because the console answered, which is the exact outage an operator opens this page for.
//!
//! ## Neither answers an id
//!
//! `/healthz` is unauthenticated, so naming an account or a key here would leak the provider
//! lineup on a port an operator may well expose. Counters only, plus the replica name - the only
//! way to tell from outside whether a scaled `api` service is being load balanced.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use chrono::NaiveDateTime;
use serde_json::{json, Value};

use crate::state::AppState;
use crate::wiring::health_history::{self, History};
use crate::wiring::page_probe::{self, PageStatus};

/// The health router. State is attached by the parent composition point.
pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/healthz", get(healthz)).route("/health", get(health))
}

/// Liveness: counters, version, uptime, replica. Touches nothing.
async fn healthz(State(state): State<Arc<AppState>>) -> Json<Value> {
    let admission = state.admission_snapshot();
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime": state.infra.started.elapsed().as_secs(),
        // Numbers only, never ids: this endpoint is unauthenticated.
        "inFlight": admission.in_flight,
        "maxInFlight": admission.max_in_flight,
        "rejectedInFlight": admission.rejected,
        "rejectedTooLarge": admission.too_large,
        "releasedSlots": admission.released,
        "concurrentKeys": admission.keys_holding_a_slot,
        // Which replica answered, so a scaled deployment can be shown to be balanced.
        "replica": state.infra.replica(),
    }))
}

/// Status, the database's answer, both page documents and the 90-day history the dashboard draws.
async fn health(State(state): State<Arc<AppState>>) -> Json<Value> {
    let database = match wp_db::ping(&state.infra.pool).await {
        Ok(()) => "ok",
        Err(_) => "down",
    };
    let now = chrono::Utc::now().naive_utc();
    let pages = sample_pages(&state, database, now).await;
    let history = read_history(&state, now).await;
    Json(json!({
        "status": if database == "ok" { "ok" } else { "degraded" },
        "version": env!("CARGO_PKG_VERSION"),
        "uptime": state.infra.started.elapsed().as_secs(),
        "timestamp": now.and_utc().to_rfc3339(),
        "services": services(database, &pages, &history),
    }))
}

/// The four service rows, split out so their shape is testable without a database.
///
/// Every row carries a `history` array, including the two pages: the page component maps over
/// all four, and an absent array takes the route down.
fn services(database: &str, pages: &PageStatus, history: &History) -> Value {
    json!({
        "api": { "status": PageStatus::OK, "history": history.api },
        "database": { "status": database, "history": history.database },
        "console": { "status": pages.console, "history": history.console },
        "chat": { "status": pages.chat, "history": history.chat },
    })
}

/// Probe both documents when a sample is due, and read the stored answers back when it is not.
///
/// The probe and the insert share one throttle on purpose. Probing on every page load would put
/// two HTTP round trips through nginx behind a page an operator leaves open, and probing on a
/// separate schedule would store a console status from one minute beside an API status from
/// another in the same row.
async fn sample_pages(state: &Arc<AppState>, database: &str, now: NaiveDateTime) -> PageStatus {
    let interval = state.infra.config.health_sample_interval_ms;
    let latest = health_history::latest(&state.infra.pool).await.ok().flatten();
    if !health_history::due(latest.as_ref(), now, interval) {
        return latest.map(|row| row.pages()).unwrap_or_else(PageStatus::unknown);
    }
    let pages = page_probe::probe_all(&state.infra.config.web_origin).await;
    // Not awaited for its answer: a failed sample means the database is the broken thing, and
    // that is already what `database` reports.
    let _ = health_history::record(&state.infra.pool, database, &pages, now).await;
    pages
}

/// The 90-day window, or 90 unknown days when it cannot be read.
async fn read_history(state: &Arc<AppState>, now: NaiveDateTime) -> History {
    let days = health_history::HISTORY_DAYS;
    match health_history::read(&state.infra.pool, now.date(), days).await {
        Ok(history) => history,
        Err(_) => History::empty(days),
    }
}

#[cfg(test)]
mod tests;