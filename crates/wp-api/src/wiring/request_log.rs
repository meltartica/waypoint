//! One page of the request log.
//!
//! ## Scoped to a person, like the figures above it
//!
//! The log is the detail behind the totals, so it carries the same filter: a caller sees
//! their own requests. Widening it to everyone would let the log contradict the card above it,
//! and would disclose traffic to a viewer who only holds `usage.view`.
//!
//! ## Sequential paging is keyset on `(timestamp, id)`
//!
//! A page starts strictly past the last row of the page before (`timestamp`, then `id`
//! as the tiebreaker), never from an offset: deep pages read only the rows they return.
//! Previous walks the same two columns upward and reverses the result, so both directions
//! use the `(user_id, timestamp)` index and never count skipped rows. One extra row tells
//! the route whether the next token exists.
//!
//! ## `total` is a capped count, not the page length
//!
//! The count subquery stops at [`TOTAL_CAP`] + 1 rows, so a wide range costs a bounded
//! scan per page; beyond the cap `total_capped` is true and `total` is the cap (the UI
//! renders it as a lower bound, `10000+`). A row inserted between the two statements
//! changes the total by one, which the next page load corrects.
//!
//! ## The nullable columns stay nullable
//!
//! `ttft_ms` is NULL for a buffered request and `status_code` for a row written before the
//! column existed. Decoding them as `Option` is what keeps "never measured" distinguishable
//! from "measured zero" — a `ttft_ms` of 0 would claim the first token arrived instantly.

use chrono::NaiveDateTime;
use sqlx::PgPool;
use wp_admin::analytics::{Cursor, CursorDirection, RequestItem, TOTAL_CAP};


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

const COUNT_SQL: &str = "SELECT count(*)::int8 FROM ( \
     SELECT 1 FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 LIMIT $3 \
     ) AS capped";

fn first_sql() -> String {
    format!(
        "SELECT {COLUMNS} FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 \
         ORDER BY \"timestamp\" DESC, id DESC LIMIT $3"
    )
}

fn older_sql() -> String {
    format!(
        "SELECT {COLUMNS} FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 \
         AND (\"timestamp\" < $3 OR (\"timestamp\" = $3 AND id < $4)) \
         ORDER BY \"timestamp\" DESC, id DESC LIMIT $5"
    )
}

fn newer_sql() -> String {
    format!(
        "SELECT {COLUMNS} FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 \
         AND (\"timestamp\" > $3 OR (\"timestamp\" = $3 AND id > $4)) \
         ORDER BY \"timestamp\" ASC, id ASC LIMIT $5"
    )
}

/// A resolved page: the rows newest first plus the paging metadata the route shapes.
#[derive(Debug, Clone, PartialEq)]
pub struct PageResult {
    /// The rows in this page, newest first.
    pub items: Vec<RequestItem>,
    /// Matching rows in range's window, capped at [`TOTAL_CAP`].
    pub total: u64,
    /// True when the count stopped at [`TOTAL_CAP`], so `total` is a lower bound.
    pub total_capped: bool,
    /// Token for the next (older) page, when one exists.
    pub next_cursor: Option<String>,
    /// Token for the previous (newer) page, when one exists.
    pub prev_cursor: Option<String>,
}

/// One page, newest first. `page_size` is already clamped by the route; `cursor` is the
/// parsed keyset boundary from the previous page's `next_cursor`/`prev_cursor`.
pub async fn page(
    pool: &PgPool,
    since: NaiveDateTime,
    user: &str,
    cursor: Option<&Cursor>,
    page_size: u32,
) -> Result<PageResult, String> {
    let counted = sqlx::query_scalar::<_, i64>(COUNT_SQL)
        .bind(since)
        .bind(user)
        .bind(TOTAL_CAP as i64 + 1)
        .fetch_one(pool)
        .await
        .map_err(|error| error.to_string())?;
    let total_capped = counted > TOTAL_CAP as i64;
    let total = counted.clamp(0, TOTAL_CAP as i64) as u64;

    let page_len = page_size as usize;
    let limit = i64::from(page_size) + 1;
    let (mut rows, has_more_older, has_more_newer) = match cursor.map(|c| c.direction) {
        None | Some(CursorDirection::Older) => {
            let sql = if cursor.is_some() { older_sql() } else { first_sql() };
            let rows = fetch_rows(pool, &sql, since, user, cursor, limit).await?;
            let has_more_older = rows.len() > page_len;
            (rows, has_more_older, cursor.is_some())
        }
        Some(CursorDirection::Newer) => {
            let rows = fetch_rows(pool, &newer_sql(), since, user, cursor, limit).await?;
            let has_more_newer = rows.len() > page_len;
            (rows, true, has_more_newer)
        }
    };
    if cursor.map(|c| c.direction) == Some(CursorDirection::Newer) {
        if rows.len() > page_len {
            rows.pop();
        }
        rows.reverse();
    } else {
        rows.truncate(page_len);
    }
    let items: Vec<RequestItem> = rows.into_iter().map(item_of).collect();
    let next_cursor = if has_more_older {
        items
            .last()
            .map(|item| Cursor::older(item.timestamp, item.id.clone()).encode())
    } else {
        None
    };
    let prev_cursor = if has_more_newer {
        items
            .first()
            .map(|item| Cursor::newer(item.timestamp, item.id.clone()).encode())
    } else {
        None
    };
    Ok(PageResult {
        items,
        total,
        total_capped,
        next_cursor,
        prev_cursor,
    })
}

async fn fetch_rows(
    pool: &PgPool,
    sql: &str,
    since: NaiveDateTime,
    user: &str,
    cursor: Option<&Cursor>,
    limit: i64,
) -> Result<Vec<LogRow>, String> {
    let mut query = sqlx::query_as::<_, LogRow>(sql).bind(since).bind(user);
    query = match cursor {
        Some(cursor) => query
            .bind(cursor.timestamp)
            .bind(cursor.id.as_str())
            .bind(limit),
        None => query.bind(limit),
    };
    query.fetch_all(pool).await.map_err(|error| error.to_string())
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
