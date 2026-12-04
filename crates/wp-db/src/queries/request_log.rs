//! `record_request`: the **single writer** of the usage row.
//!
//! One function, deliberately. When several paths wrote the row, a streamed request
//! that fell back to the buffered path wrote **two** rows and Cost/Usage counted the
//! call twice; when the failure path wrote its own row, the columns it forgot were
//! exactly the attribution columns nobody noticed were always empty. A single writer
//! means a failure or abort path cannot leak a row the success path suppresses, and it
//! means the column list is written once.
//!
//! ## The quoted `timestamp`
//!
//! [`INSERT_SQL`] quotes it: `requests."timestamp"`. Prisma always writes the column
//! quoted, and an unquoted `timestamp` is read as a type keyword in several
//! positions, so the quotes are load-bearing rather than decorative. A test asserts
//! they survive an edit, because this is the one bug that fails only against a real
//! database.
//!
//! The writer also **supplies** the timestamp instead of letting the column default
//! fire: logging is queued, so `DEFAULT CURRENT_TIMESTAMP` would record when the row
//! was written rather than when the request happened.

use chrono::NaiveDateTime;
use sqlx::PgPool;

use crate::error::Result;
use crate::models::request::RequestStatus;

/// The insert, with every `NOT NULL` column bound explicitly.
///
/// Columns with a database default (`cache_read_tokens`, `cache_write_tokens`,
/// `unpriced`) are still listed: a writer that omitted them would let a default decide
/// a fact about a request, and `unpriced` in particular must be the caller's answer,
/// not `false`.
pub const INSERT_SQL: &str = "\
INSERT INTO requests (id, user_id, provider, model, input_tokens, output_tokens, \
       cache_read_tokens, cache_write_tokens, cost, unpriced, latency_ms, ttft_ms, status, \
       status_code, error, gateway_key_id, gateway_key_prefix, user_agent, client_ip, \
       stream_requested, outcome, upstream_attempts, quarantined_skips, \"timestamp\") \
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, \
        $19, $20, $21, $22, $23, $24) \
RETURNING id";

/// The replay-body insert.
///
/// A separate statement rather than a second write in [`record_request`]: the body is
/// large, arrives in its own table, and the caller decides whether to store one at
/// all (`noLog` keys store nothing).
pub const INSERT_BODY_SQL: &str = "\
INSERT INTO request_bodies (id, request_id, body, bytes, truncated, stripped_parts) \
VALUES ($1, $2, $3, $4, $5, $6) \
RETURNING id";

/// Everything one usage row needs.
///
/// Borrowed rather than owned: the caller already holds these as fields of its own
/// entry type, and this crate must not become the place where a request's data is
/// copied.
#[derive(Debug, Clone)]
pub struct NewRequest<'a> {
    /// Owning user. A gateway key's owner, or the dashboard user.
    pub user_id: &'a str,
    /// Which provider served it. Required: a refusal that never reached a provider is
    /// not logged as a usage row at all.
    pub provider: &'a str,
    /// The model that actually ran, after alias resolution.
    pub model: &'a str,
    /// Prompt tokens. Zero on a failure.
    pub input_tokens: u32,
    /// Completion tokens. Zero on a failure.
    pub output_tokens: u32,
    /// Cache-read tokens the provider reported.
    pub cache_read_tokens: u32,
    /// Cache-write tokens the provider reported.
    pub cache_write_tokens: u32,
    /// Cost in USD. Zero and `unpriced` when no price matched, never an estimate.
    pub cost: f64,
    /// True when no catalog price matched.
    pub unpriced: bool,
    /// Total wall time.
    pub latency_ms: u32,
    /// Time to first visible token, or `None` for a buffered call.
    pub ttft_ms: Option<u32>,
    /// How it ended, as the stored spelling.
    pub status: RequestStatus,
    /// The status the caller saw. `None` derives one from `status`.
    pub status_code: Option<u16>,
    /// Error text, when there was one.
    pub error: Option<&'a str>,
    /// The key used, when one was. **Soft reference**: no foreign key.
    pub gateway_key_id: Option<&'a str>,
    /// The presented key's display prefix.
    pub gateway_key_prefix: Option<&'a str>,
    /// Client `User-Agent`.
    pub user_agent: Option<&'a str>,
    /// Client address.
    pub client_ip: Option<&'a str>,
    /// True when the caller asked for a stream, whatever came back.
    pub stream_requested: Option<bool>,
    /// How it resolved, as the stored spelling. See
    /// [`crate::models::request::StreamOutcome`].
    pub outcome: Option<&'a str>,
    /// Accounts tried before one answered.
    pub upstream_attempts: Option<u32>,
    /// Requests against an account it had been quarantined for.
    pub quarantined_skips: Option<u32>,
    /// When the request happened, UTC. Supplied, never defaulted.
    pub timestamp: NaiveDateTime,
}

/// A body to store for a request that can be replayed.
#[derive(Debug, Clone)]
pub struct NewRequestBody<'a> {
    /// The request this body belongs to.
    pub request_id: &'a str,
    /// The normalised request, with transport state already stripped.
    pub body: &'a serde_json::Value,
    /// Size in bytes, as stored.
    pub bytes: i32,
    /// True when the cap cut it. A truncated body is not replayable.
    pub truncated: bool,
    /// Parts dropped because they cannot be replayed faithfully.
    pub stripped_parts: i32,
}

/// Write one usage row and return its id.
///
/// Mints the id here, as Prisma's client-side `cuid()` did: the primary key is not a
/// caller input. A caller-supplied id is a caller-supplied primary key, which is how a
/// duplicate-key error becomes a lost usage row.
///
/// The caller must **await** this on the queued writer, not inline in a streaming
/// generator: awaiting it before the terminal frame means the client's stream cannot
/// close until the database has answered.
pub async fn record_request(pool: &PgPool, entry: &NewRequest<'_>) -> Result<String> {
    let status_code = entry
        .status_code
        .map_or_else(|| i32::from(default_status_code(entry.status)), i32::from);
    let id = uuid::Uuid::new_v4().to_string();
    let returned: String = sqlx::query_scalar(INSERT_SQL)
        .bind(&id)
        .bind(entry.user_id)
        .bind(entry.provider)
        .bind(entry.model)
        .bind(as_i32(entry.input_tokens))
        .bind(as_i32(entry.output_tokens))
        .bind(as_i32(entry.cache_read_tokens))
        .bind(as_i32(entry.cache_write_tokens))
        .bind(entry.cost)
        .bind(entry.unpriced)
        .bind(as_i32(entry.latency_ms))
        .bind(entry.ttft_ms.map(as_i32))
        .bind(entry.status.as_str())
        .bind(status_code)
        .bind(entry.error.map(truncate_error))
        .bind(entry.gateway_key_id)
        .bind(entry.gateway_key_prefix)
        .bind(entry.user_agent.map(truncate_user_agent))
        .bind(entry.client_ip)
        .bind(entry.stream_requested)
        .bind(entry.outcome)
        .bind(entry.upstream_attempts.map(as_i32))
        .bind(entry.quarantined_skips.map(as_i32))
        .bind(entry.timestamp)
        .fetch_one(pool)
        .await?;
    // `RETURNING id` must be the id just written, not one the writer would have to
    // trust a default for — the column has no default (see `migrations/README.md`).
    debug_assert_eq!(returned, id);
    Ok(returned)
}

/// Store a replayable body.
///
/// Called on the **failure** path too: the rows someone most wants to retry ("the
/// account was disabled, run it again") are exactly the ones that failed, and storing
/// a body only on success leaves those rows with nothing.
pub async fn record_request_body(pool: &PgPool, body: &NewRequestBody<'_>) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let returned: String = sqlx::query_scalar(INSERT_BODY_SQL)
        .bind(&id)
        .bind(body.request_id)
        .bind(sqlx::types::Json(body.body))
        .bind(body.bytes)
        .bind(body.truncated)
        .bind(body.stripped_parts)
        .fetch_one(pool)
        .await?;
    Ok(returned)
}

/// The status code a row gets when the caller supplied none.
const fn default_status_code(status: RequestStatus) -> u16 {
    match status {
        RequestStatus::Success => 200,
        RequestStatus::Failed => 502,
        RequestStatus::RateLimited => 429,
    }
}

/// Token and latency counters are `INTEGER` columns; saturate rather than wrap.
fn as_i32(value: u32) -> i32 {
    i32::try_from(value).unwrap_or(i32::MAX)
}

/// The error column is capped, as the writer always did: a provider stack trace is
/// not a usage record.
fn truncate_error(text: &str) -> &str {
    cut(text, 500)
}

/// Same cap for the client's own `User-Agent`, which is attacker-controlled input.
fn truncate_user_agent(text: &str) -> &str {
    cut(text, 500)
}

/// Cut `text` to at most `max` **bytes** on a character boundary.
fn cut(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Trap 8 on the write path: the camelCase column must be quoted, or Postgres
    /// reads `timestamp` as a type keyword and the insert fails only against a real
    /// database.
    #[test]
    fn the_timestamp_column_is_quoted_in_the_insert() {
        assert!(INSERT_SQL.contains("\"timestamp\")"), "the column list must quote it");
        assert!(INSERT_SQL.contains("\"timestamp\""));
        assert!(!INSERT_SQL.contains(" timestamp,"), "an unquoted column in the list");
    }

    /// Every bound column needs its placeholder, and no placeholder may be left
    /// without a column: a mismatch is a runtime error on a path with no test database.
    #[test]
    fn the_placeholder_list_matches_the_column_list() {
        assert_eq!(INSERT_SQL.matches('$').count(), 24);
        assert!(!INSERT_SQL.contains("$25"));
        for n in 1..=24 {
            assert!(INSERT_SQL.contains(&format!("${n}")), "placeholder ${n} is missing");
        }
        assert!(INSERT_SQL.contains("RETURNING id"));
    }

    /// The three columns with a database default are still written explicitly: a
    /// default must not decide whether a request was priced.
    #[test]
    fn the_defaulted_columns_are_written_by_the_caller() {
        for column in ["cache_read_tokens", "cache_write_tokens", "unpriced"] {
            assert!(INSERT_SQL.contains(column), "{column} must be explicit");
        }
    }

    /// A usage row is never updated by this crate: one writer, insert only.
    #[test]
    fn this_module_contains_no_update_or_delete() {
        assert!(!INSERT_SQL.to_ascii_uppercase().contains("UPDATE"));
        assert!(!INSERT_SQL.to_ascii_uppercase().contains("DELETE"));
        assert!(!INSERT_BODY_SQL.to_ascii_uppercase().contains("UPDATE"));
    }

    /// A supplied status wins; a missing one derives from the outcome.
    #[test]
    fn a_missing_status_code_is_derived() {
        assert_eq!(default_status_code(RequestStatus::Success), 200);
        assert_eq!(default_status_code(RequestStatus::Failed), 502);
        assert_eq!(default_status_code(RequestStatus::RateLimited), 429);
    }

    /// Truncation must not split a multi-byte character, which would panic the writer
    /// on exactly the input an attacker controls.
    #[test]
    fn truncation_respects_character_boundaries() {
        let long = "é".repeat(400);
        let cut_error = truncate_error(&long);
        assert!(cut_error.len() <= 500);
        assert!(cut_error.chars().all(|c| c == 'é'), "no half a character");
        assert_eq!(truncate_error("short"), "short");
    }

    /// A counter past `i32` saturates instead of wrapping to a negative token count.
    #[test]
    fn counters_saturate_rather_than_wrap() {
        assert_eq!(as_i32(7), 7);
        assert_eq!(as_i32(u32::MAX), i32::MAX);
    }
}
