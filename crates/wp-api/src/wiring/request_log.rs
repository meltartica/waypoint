//! One page of the request log.
//!
//! ## Scoped to a person, like the figures above it
//!
//! The log is the detail behind the totals, so it carries the same filter: a caller sees
//! their own requests. Widening it to everyone would let the log contradict the card above it,
//! and would disclose traffic to a viewer who only holds `usage.view`.
//!
//! ## `total` is a count, not the page length
//!
//! The pager divides by it, so it is the number of matching rows. Counting with a second
//! statement rather than `OVER ()` keeps the page query index-friendly; the two run in the
//! same request and a row inserted between them changes the total by one, which the next
//! page load corrects.
//!
//! ## The nullable columns stay nullable
//!
//! `ttft_ms` is NULL for a buffered request and `status_code` for a row written before the
//! column existed. Decoding them as `Option` is what keeps "never measured" distinguishable
//! from "measured zero" — a `ttft_ms` of 0 would claim the first token arrived instantly.

use chrono::NaiveDateTime;
use sqlx::PgPool;
use wp_admin::analytics::RequestItem;


/// One row of `requests`, decoded by column name.
///
/// Named rather than a positional tuple because sixteen columns in a tuple is an argument
/// list nobody can check: a swap between `input_tokens` and `output_tokens` compiles.
#[derive(sqlx::FromRow)]
struct LogRow {
    id: String,
    provider: String,
    model: String,
    input_tokens: i32,
    output_tokens: i32,
    cache_read_tokens: i32,
    cache_write_tokens: i32,
    cost: f64,
    unpriced: bool,
    latency_ms: i32,
    ttft_ms: Option<i32>,
    status: String,
    status_code: Option<i32>,
    gateway_key_prefix: Option<String>,
    client_ip: Option<String>,
    user_agent: Option<String>,
    timestamp: NaiveDateTime,
}

const COLUMNS: &str = "id, provider, model, input_tokens, output_tokens, cache_read_tokens, \
     cache_write_tokens, cost, unpriced, latency_ms, ttft_ms, status, status_code, \
     gateway_key_prefix, client_ip, user_agent, \"timestamp\"";

const COUNT_SQL: &str = "SELECT count(*)::int8 FROM requests \
     WHERE \"timestamp\" >= $1 AND user_id = $2";

/// One page, newest first. `page` and `page_size` are already clamped by the route.
pub async fn page(
    pool: &PgPool,
    since: NaiveDateTime,
    user: &str,
    page: u32,
    page_size: u32,
) -> Result<(Vec<RequestItem>, u64), String> {
    let total = sqlx::query_scalar::<_, i64>(COUNT_SQL)
        .bind(since)
        .bind(user)
        .fetch_one(pool)
        .await
        .map_err(|error| error.to_string())?;
    let sql = format!(
        "SELECT {COLUMNS} FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 \
         ORDER BY \"timestamp\" DESC, id DESC LIMIT $3 OFFSET $4"
    );
    let offset = i64::from(page.saturating_sub(1)) * i64::from(page_size);
    let rows = sqlx::query_as::<_, LogRow>(&sql)
        .bind(since)
        .bind(user)
        .bind(i64::from(page_size))
        .bind(offset)
        .fetch_all(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok((
        rows.into_iter().map(item_of).collect(),
        total.max(0) as u64,
    ))
}

/// A stored row as the page-facing item.
///
/// `tokens_per_second` is derived rather than stored, so it is computed where the rest of the
/// arithmetic lives ([`wp_admin::analytics::tokens_per_second`]) instead of a second time here.
fn item_of(row: LogRow) -> RequestItem {
    let input_tokens = count(row.input_tokens);
    let output_tokens = count(row.output_tokens);
    RequestItem {
        id: row.id,
        provider: row.provider,
        model: row.model,
        input_tokens,
        output_tokens,
        cache_read_tokens: count(row.cache_read_tokens),
        cache_write_tokens: count(row.cache_write_tokens),
        cost: row.cost,
        unpriced: row.unpriced,
        latency_ms: count(row.latency_ms),
        ttft_ms: row.ttft_ms.map(count),
        status: row.status,
        status_code: row.status_code.map(|code| code.clamp(0, i32::from(u16::MAX)) as u16),
        gateway_key_prefix: row.gateway_key_prefix,
        client_ip: row.client_ip,
        user_agent: row.user_agent,
        timestamp: row.timestamp,
    }
}

/// A `BIGINT`-free cast: every counter is non-negative in practice, and the cast would wrap a
/// negative one into four billion.
fn count(value: i32) -> u32 {
    u32::try_from(value).unwrap_or(0)
}

#[cfg(test)]
mod tests;
