//! The JSON shapes the usage page reads.
//!
//! ## Every name here is a name the browser wrote first
//!
//! This file is a translation, not a design. `Dashboard.tsx`, `usage-by-model-table.tsx`
//! and `usage-by-user-table.tsx` each declare an interface, and a field that is missing
//! arrives as `undefined`: the card prints `$NaN`, the chart draws nothing, the table is
//! empty, and no error appears anywhere. That is exactly how the dashboard shipped empty
//! once already, so the names below are the browser's, spelled the same way.
//!
//! ## Aggregates are spread, not nested
//!
//! `UsageAggregate` in `wp_admin::analytics` is a Rust struct with snake_case fields; the
//! page wants `requests`, `input`, `cacheRead`, `cacheWrite`, `output`, `cost` beside the
//! row's own keys (it was a TypeScript `interface extends`). So [`aggregate_of`] returns an
//! object that is merged into the row rather than a nested `aggregate: {...}` — nesting it
//! would be tidier and would break every table.
//!
//! ## `bucket` is a string in both shapes
//!
//! The bounded ranges send an ISO instant and the page formats it with `toLocaleDateString`;
//! `total` sends the literal `"Total"`, because a single bucket has no date to format. Both
//! are strings on the wire, and the page chooses which formatter to use from the range it
//! asked for — not from what the bucket looks like.

use serde_json::{json, Value};
use wp_admin::analytics::{
    Analytics, ModelRow, Range, RequestPage, SeriesPoint, UsageAggregate, UserRow,
};

/// The whole payload for `GET /tokens/analytics`.
///
/// `whole` is the aggregate the totals were computed from. It is passed rather than derived
/// because [`wp_admin::analytics::Totals`] keeps only `tokens` (input + output) and the
/// `total` range needs the two halves separately: the chart plots them summed, and a bucket
/// that claimed every token was input would be wrong for anyone reading the series itself.
pub(super) fn analytics_json(payload: &Analytics, whole: &UsageAggregate) -> Value {
    let mut body = json!({
        "range": payload.range.as_str(),
        "since": payload.since.and_utc().to_rfc3339(),
        "totals": totals(payload),
        "series": series(payload.range, &payload.series, whole),
        "byModel": payload.by_model.iter().map(model_row).collect::<Vec<Value>>(),
    });
    if let Some(rows) = &payload.by_user {
        body["byUser"] = rows.iter().map(user_row).collect();
    }
    body
}

/// The headline figures.
///
/// `tokens` is `input + output` and cache tokens sit beside it; `cacheReadShare` is measured
/// against `input + cacheRead` because that is the pool a provider could have cached. See
/// the module doc of [`wp_admin::analytics`] for why cache tokens are never folded in.
fn totals(payload: &Analytics) -> Value {
    let totals = &payload.totals;
    json!({
        "cost": totals.cost,
        "requests": totals.requests,
        "tokens": totals.tokens,
        "unpriced": totals.unpriced,
        "cacheReadTokens": totals.cache_read_tokens,
        "cacheWriteTokens": totals.cache_write_tokens,
        "cacheReadShare": totals.cache_read_share,
    })
}

/// The series, or one synthetic point for `total`.
///
/// `Range::Total` has no time axis, and the TS sent `[{bucket: "Total", …the totals}]` rather
/// than an empty array: both charts keep their shape and the same numbers appear in the same
/// place whichever range is selected. The point carries the real aggregate, so the two charts
/// and any future reader of the series agree with the totals beside them.
fn series(range: Range, points: &[SeriesPoint], whole: &UsageAggregate) -> Vec<Value> {
    if range == Range::Total {
        let mut point = aggregate_of(whole);
        point["bucket"] = json!("Total");
        return vec![point];
    }
    points
        .iter()
        .map(|point| {
            let mut row = aggregate_of(&point.aggregate);
            row["bucket"] = json!(point.bucket.and_utc().to_rfc3339());
            row
        })
        .collect()
}

/// One row of the per-model table.
fn model_row(row: &ModelRow) -> Value {
    let mut value = aggregate_of(&row.aggregate);
    value["model"] = json!(row.model);
    value["name"] = json!(row.name);
    value
}

/// One row of the per-user table. `lastUsed` is null when the person had no request in the
/// window, which the page renders as a dash rather than as the epoch.
fn user_row(row: &UserRow) -> Value {
    let mut value = aggregate_of(&row.aggregate);
    value["id"] = json!(row.id);
    value["user"] = json!(row.user);
    value["email"] = json!(row.email);
    value["lastUsed"] = match row.last_used {
        Some(instant) => json!(instant.and_utc().to_rfc3339()),
        None => Value::Null,
    };
    value
}

/// The aggregate fields, as the page names them.
pub(super) fn aggregate_of(aggregate: &UsageAggregate) -> Value {
    json!({
        "requests": aggregate.requests,
        "input": aggregate.input,
        "cacheRead": aggregate.cache_read,
        "cacheWrite": aggregate.cache_write,
        "output": aggregate.output,
        "cost": aggregate.cost,
    })
}

/// The page of the request log.
pub(super) fn request_page(page: &RequestPage) -> Value {
    json!({
        "items": page.items.iter().map(request_item).collect::<Vec<Value>>(),
        "total": page.total,
        "totalCapped": page.total_capped,
        "page": page.page,
        "pageSize": page.page_size,
        "nextCursor": page.next_cursor,
        "prevCursor": page.prev_cursor,
    })
}

/// One logged request.
///
/// `provider` is the adapter id rather than the display label: the table looks the label up
/// itself so a provider rename does not need a new API, and `statusCode` is what the badge
/// paints while `status` stays the word the log recorded.
fn request_item(item: &wp_admin::analytics::LoggedRequest) -> Value {
    json!({
        "id": item.id,
        "provider": item.provider,
        "model": item.model,
        "name": item.name,
        "inputTokens": item.input_tokens,
        "outputTokens": item.output_tokens,
        "cacheReadTokens": item.cache_read_tokens,
        "cacheWriteTokens": item.cache_write_tokens,
        "cost": item.cost,
        "unpriced": item.unpriced,
        "latencyMs": item.latency_ms,
        "ttftMs": item.ttft_ms,
        "tokensPerSecond": item.tokens_per_second,
        "status": item.status,
        "statusCode": item.status_code,
        "gatewayKeyPrefix": item.gateway_key_prefix,
        "clientIp": item.client_ip,
        "userAgent": item.user_agent,
        "timestamp": item.timestamp.and_utc().to_rfc3339(),
    })
}

#[cfg(test)]
mod tests;
