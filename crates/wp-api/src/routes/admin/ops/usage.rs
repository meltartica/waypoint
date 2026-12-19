//! Usage analytics: the reads over `requests`.
//!
//! ## Two columns are camelCase with no `@map`
//!
//! `requests."timestamp"` is quoted in raw SQL (`AGENTS.md` §11 trap 8): unquoted, Postgres
//! lowercases the identifier and every statement fails with "column does not exist".

use std::sync::Arc;

use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::json;

use crate::error::ApiError;
use crate::routes::admin::gate::UsageView;
use crate::routes::admin::respond::{ok, plain, Reply};
use crate::state::AppState;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct RangeQuery {
    range: Option<String>,
    /// `include=users` asks for the per-user breakdown, which needs `usage.viewAll`.
    include: Option<String>,
    page: Option<u32>,
    /// Opaque keyset token from the previous response's `nextCursor`/`prevCursor`.
    cursor: Option<String>,
    #[serde(rename = "pageSize")]
    page_size: Option<u32>,
}

fn range_of(raw: Option<&str>) -> wp_admin::analytics::Range {
    raw.and_then(wp_admin::analytics::Range::parse)
        .unwrap_or(wp_admin::analytics::Range::Days)
}

/// Resolve paging input into a keyset position.
///
/// A cursor wins. Without one, `page=1` (or absent) is the first keyset page; deeper
/// legacy pages are refused because offset scanning is what this route retired. A
/// malformed cursor is a 400, never silently treated as page one.
fn position_of(
    page: Option<u32>,
    raw_cursor: Option<&str>,
) -> Result<Option<wp_admin::analytics::Cursor>, ApiError> {
    if let Some(raw) = raw_cursor {
        return wp_admin::analytics::Cursor::parse(raw).map(Some).ok_or_else(|| {
            ApiError::bad_request(
                "INVALID_CURSOR",
                "That page cursor is not valid. Reload the request log.",
            )
        });
    }
    if page.unwrap_or(1) > 1 {
        return Err(ApiError::bad_request(
            "PAGE_GONE",
            "Page numbers past 1 were retired. Follow nextCursor and prevCursor instead.",
        ));
    }
    Ok(None)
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
    let prices = state.admin.prices.rows().await.unwrap_or_default();
    wp_admin::analytics::NameIndex::from_prices(prices.as_slice())
}

/// A failed read is a 503 with a name, not an empty dashboard: an empty page is a claim
/// about usage, and it would be false.
fn unreadable(detail: String) -> ApiError {
    ApiError::unavailable("USAGE_UNREADABLE", format!("The usage figures could not be read: {detail}"))
}

/// One page of the request log, keyset-paginated.
///
/// Scoped to the caller, like the analytics above. `total` is a capped count of matching
/// rows (see [`wp_admin::analytics::TOTAL_CAP`]); `nextCursor`/`prevCursor` step pages
/// without offset scans. Legacy `page` is accepted only as 1.
pub(crate) async fn tokens_requests(
    who: UsageView,
    State(state): State<Arc<AppState>>,
    Query(query): Query<RangeQuery>,
) -> Reply {
    let range = range_of(query.range.as_deref());
    let since = range.since(state.admin.clock.now());
    let cursor = position_of(query.page, query.cursor.as_deref())?;
    let page_size = query.page_size.unwrap_or(20).clamp(1, 200);
    let user = who.user_id().to_owned();
    let result = crate::wiring::request_log::page(
        &state.infra.pool,
        since,
        &user,
        cursor.as_ref(),
        page_size,
    )
    .await
    .map_err(unreadable)?;
    let names = names(&state).await;
    let meta = wp_admin::analytics::PageMeta {
        total: result.total,
        total_capped: result.total_capped,
        // Keyset pages have no offset to count, so the legacy page field stays 1.
        page: 1,
        page_size,
        next_cursor: result.next_cursor,
        prev_cursor: result.prev_cursor,
    };
    let shaped = wp_admin::analytics::shape_page(&result.items, &names, meta);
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

#[cfg(test)]
mod tests;
