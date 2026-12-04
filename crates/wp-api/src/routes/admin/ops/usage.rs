//! Usage analytics, the prompt cache, and replay: the three reads over `requests`.
//!
//! ## The cache's saving is weighted by `hits`
//!
//! `saved_usd` is stored **per entry**: what one avoided call would have cost. Multiplying by
//! the entry's hits is what makes the number mean "what this cache saved", and summing the
//! column alone would count a popular entry once however often it answered. That weighting is
//! `wp_features::cache`'s ([`wp_features::cache::overview`]) — this file only reports it,
//! together with the process counters, because a hit serves its answer without writing
//! anything except `hits`, so "misses" exist nowhere else and a hit rate needs both.
//!
//! ## Replay runs with the replayer's authority
//!
//! `/requests/{id}/replayable` answers from `request_bodies`, which is a plain row; running
//! the replay goes through [`crate::routes::public::generate::buffered`], the **same**
//! generation function every public surface uses. That is the whole point: the destination is
//! re-resolved through current routing (the stored row names a model, not a provider), the
//! attempt is recorded as a new request against whoever pressed the button, and a second
//! provider-calling path is exactly what this codebase does not have.
//!
//! A replay is **buffered, always**, even when the stored request asked for `stream`. The
//! dashboard prints one finished answer; streaming into a JSON body would mean buffering the
//! stream first and pretending, and the stored body carries no transport state anyway
//! (`mcp`, `webSearch`, the caller id and the signal are never stored).
//!
//! A body that was truncated on the way in answers **409 `NOT_REPLAYABLE`**: the kept part
//! would run a prompt the caller never sent, which is worse than no button.
//!
//! ## Two columns are camelCase with no `@map`
//!
//! `requests."timestamp"` is quoted in raw SQL (`AGENTS.md` §11 trap 8): unquoted, Postgres
//! lowercases the identifier and every statement fails with "column does not exist".

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::routes::admin::gate::UsageView;
use crate::routes::admin::respond::{not_found, ok, plain, Reply};
use crate::routes::public::common::RequestCancellation;
use crate::routes::public::generate;
use crate::state::AppState;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct RangeQuery {
    range: Option<String>,
    /// `include=users` asks for the per-user breakdown, which needs `usage.viewAll`.
    include: Option<String>,
    page: Option<u32>,
    #[serde(rename = "pageSize")]
    page_size: Option<u32>,
}

fn range_of(raw: Option<&str>) -> wp_admin::analytics::Range {
    raw.and_then(wp_admin::analytics::Range::parse)
        .unwrap_or(wp_admin::analytics::Range::Days)
}

/// Everything the usage page draws, in one payload.
///
/// One request rather than five, because the cards, both charts and both tables are the same
/// figures sliced differently: five requests would let the total disagree with the buckets
/// beside it, and a refresh would show two different moments on one page.
///
/// ## Every figure is the caller's own
///
/// `totals`, `series` and `byModel` are scoped to the caller's rows, matching the TS and the
/// question the page asks ("what did I spend"). The instance-wide view is `byUser`, which is
/// a permission rather than a scope: `include=users` without `usage.viewAll` is a **403**,
/// never a silently narrower answer, so a caller is never left believing it saw everyone.
pub(crate) async fn tokens_analytics(
    who: UsageView,
    State(state): State<Arc<AppState>>,
    Query(query): Query<RangeQuery>,
) -> Reply {
    let range = range_of(query.range.as_deref());
    let wants_users = query.include.as_deref() == Some("users");
    let may_see_all = who.may(wp_types::permissions::Permission::UsageViewAll);
    if wants_users && !may_see_all {
        return Err(ApiError::new(
            403,
            "FORBIDDEN",
            "Missing permission: usage.viewAll",
        ));
    }
    let since = range.since(state.admin.clock.now());
    let user = who.user_id().to_owned();
    let pool = &state.infra.pool;
    let (aggregate, unpriced) = crate::wiring::usage_store::totals(pool, since, &user)
        .await
        .map_err(unreadable)?;
    let points = if range == wp_admin::analytics::Range::Total {
        // Total has no time axis, and `date_trunc` would still answer one bucket per month
        // over fifty-odd years of empty log. The payload builds its single point instead.
        Vec::new()
    } else {
        crate::wiring::usage_store::series(pool, since, &user, range.unit())
            .await
            .map_err(unreadable)?
    };
    let names = names(&state).await;
    let by_model = crate::wiring::usage_store::by_model(pool, since, &user, &names)
        .await
        .map_err(unreadable)?;
    let by_user = if wants_users {
        Some(
            crate::wiring::usage_store::by_user(pool, since)
                .await
                .map_err(unreadable)?,
        )
    } else {
        None
    };
    let payload = wp_admin::analytics::Analytics {
        range,
        since,
        totals: wp_admin::analytics::totals(&aggregate, unpriced),
        series: points,
        by_model,
        by_user,
    };
    Ok(ok(super::analytics_payload::analytics_json(
        &payload, &aggregate,
    )))
}

/// The price snapshot, indexed for display names. An unreadable snapshot costs names, not
/// the page: the charts and totals do not depend on it.
async fn names(state: &AppState) -> wp_admin::analytics::NameIndex {
    let prices = crate::wiring::price_store::load(&state.infra.pool)
        .await
        .unwrap_or_default();
    wp_admin::analytics::NameIndex::from_prices(&prices)
}

/// A failed read is a 503 with a name, not an empty dashboard: an empty page is a claim
/// about usage, and it would be false.
fn unreadable(detail: String) -> ApiError {
    ApiError::unavailable("USAGE_UNREADABLE", format!("The usage figures could not be read: {detail}"))
}

/// One page of the request log.
///
/// Scoped to the caller, like the analytics above. `total` is the count of matching rows, not
/// the page length, because the page is what the pager divides.
pub(crate) async fn tokens_requests(
    who: UsageView,
    State(state): State<Arc<AppState>>,
    Query(query): Query<RangeQuery>,
) -> Reply {
    let range = range_of(query.range.as_deref());
    let since = range.since(state.admin.clock.now());
    let page = query.page.unwrap_or(1).max(1);
    let page_size = query.page_size.unwrap_or(20).clamp(1, 200);
    let user = who.user_id().to_owned();
    let (rows, total) = crate::wiring::request_log::page(
        &state.infra.pool,
        since,
        &user,
        page,
        page_size,
    )
    .await
    .map_err(unreadable)?;
    let names = names(&state).await;
    let shaped = wp_admin::analytics::shape_page(&rows, &names, total, page, page_size);
    Ok(ok(super::analytics_payload::request_page(&shaped)))
}

pub(crate) async fn tokens_export(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, (String, String, String, f64)>(
        "SELECT id, provider, model, cost FROM requests ORDER BY \"timestamp\" DESC LIMIT 10000",
    )
    .fetch_all(&state.infra.pool)
    .await?;
    let mut csv = wp_admin::analytics::csv_header(&["id", "provider", "model", "cost"]);
    for (id, provider, model, cost) in rows {
        csv.push_str(&wp_admin::analytics::csv_row(
            &["id", "provider", "model", "cost"],
            &json!({"id": id, "provider": provider, "model": model, "cost": cost})
                .as_object()
                .cloned()
                .unwrap_or_default(),
        ));
    }
    Ok(axum::response::Response::builder()
        .header(axum::http::header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .body(axum::body::Body::from(csv))
        .unwrap_or_else(|_| plain()))
}


/// Is this request's stored body replayable? A body over the cap is a **409** on the replay,
/// so the check answers the same number the replay would enforce.
pub(crate) async fn replay_check(
    _: UsageView,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let body = sqlx::query_scalar::<_, Value>("SELECT body FROM request_bodies WHERE request_id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Stored body"))?;
    let bytes = body.to_string().len();
    Ok(ok(json!({
        "replayable": bytes <= wp_features::replay::REPLAY_BODY_MAX_BYTES,
        "bytes": bytes,
        "limit": wp_features::replay::REPLAY_BODY_MAX_BYTES,
    })))
}

/// Run a stored request again, as the person who pressed the button.
///
/// The stored row holds the **normalized projection** of a `ChatRequest`, so a replay is the
/// same request minus transport state: no `mcp`, no `web_search`, no attachment bytes (they
/// are named placeholders, counted in `stripped_parts`). Everything that decides where it goes
/// is resolved now, not then: the model id is routed through the current pool and the current
/// benches, so a replay may land on a different provider than the original call did. That is
/// the honest behaviour — replaying against a provider that has since been disabled would
/// answer 404 for a request the gateway can still serve.
pub(crate) async fn replay_run(
    who: UsageView,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    RequestCancellation(cancellation): RequestCancellation,
) -> Reply {
    let store = crate::wiring::replay_store::SqlReplayStore::new(state.infra.pool.clone());
    let stored = match wp_features::replay::stash::load(&store, &id).await {
        Ok(stored) => stored,
        Err(refusal) => return Err(refusal_error(refusal)),
    };
    let mut request: wp_types::ChatRequest = serde_json::from_value(stored.body)
        .map_err(|_| unreadable_body())?;
    // Always buffered: see the module docs. A replay answers one finished turn.
    request.stream = None;
    let (response, accounts) = generate::buffered(&state, &who.caller, &request, &cancellation)
        .await
        .map_err(ApiError::from)?;
    let served = generate::served_provider(&accounts, &response.model);
    let created = state.now_ms().div_euclid(1000);
    Ok(ok(json!({
        "requestId": id,
        "replayed": true,
        "provider": served.as_str(),
        // The OpenAI shape, because that is what a dashboard renders a stored turn in, and
        // every other surface's body is a superset of the same four fields.
        "response": wp_proto::openai::render_response(&response, created),
    })))
}

/// Why a stored body cannot be replayed, as the refusal the dashboard shows.
///
/// `NothingStored` is a **404** and the other two are **409**, matching
/// [`replay_check`], which already answers 404 for a missing row: the difference is "there is
/// nothing here" versus "there is something here that must not be run".
fn refusal_error(refusal: wp_features::replay::ReplayRefusal) -> ApiError {
    use wp_features::replay::ReplayRefusal;
    match refusal {
        ReplayRefusal::NothingStored => not_found("Stored body"),
        other => ApiError::new(409, "NOT_REPLAYABLE", other.reason(None)),
    }
}

/// A body that parsed on the way in and does not parse on the way out.
fn unreadable_body() -> ApiError {
    ApiError::new(
        409,
        "NOT_REPLAYABLE",
        "The stored body is not a request this gateway can run.".to_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two refusals must not be the same number: a missing body is a 404 and a body that
    /// must not be run is a 409, or the dashboard would offer a delete for the first one.
    #[test]
    fn a_missing_body_and_an_unrunnable_one_differ_in_status() {
        let missing = refusal_error(wp_features::replay::ReplayRefusal::NothingStored);
        assert_eq!(missing.status(), 404);
        for refusal in [
            wp_features::replay::ReplayRefusal::Truncated,
            wp_features::replay::ReplayRefusal::NoMessages,
        ] {
            let err = refusal_error(refusal);
            assert_eq!(err.status(), 409);
            assert_eq!(err.code(), "NOT_REPLAYABLE");
        }
    }

    /// The refusal sentences are the ones the dashboard prints, so they must not be empty and
    /// must not quote a value that could be a message body.
    #[test]
    fn a_refusal_carries_a_sentence() {
        let err = refusal_error(wp_features::replay::ReplayRefusal::Truncated);
        assert!(err.message().to_lowercase().contains("large"));
        assert!(!err.message().contains('$'));
    }
}
