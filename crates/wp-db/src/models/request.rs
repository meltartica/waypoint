//! `requests`: the usage source of truth.
//!
//! Three things about this table are load-bearing, and each is a trap that has already
//! fired once:
//!
//! 1. **`timestamp` is quoted in every statement.** `timestamp` is a type keyword as well
//!    as a column name, and Prisma always writes it quoted; raw SQL does the same for the
//!    reason it quotes `model_prices."syncedAt"` (AGENTS.md §11 trap 8), and a test in
//!    `queries::request_log` asserts the quotes survive.
//! 2. **`gateway_key_id` is a soft reference with no foreign key.** Deleting a key must
//!    not rewrite history, so the row keeps the id and the readable prefix and the DDL
//!    deliberately declares no constraint.
//! 3. **`ttft_ms` is not a streaming flag.** It is null for a buffered call, for a stream
//!    that produced no text, and for rows written before the column existed, which is
//!    why `stream_requested` and `outcome` exist beside it.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::error::{Error, Result};
use crate::types::iso_from_column;
use wp_types::{ProviderName, RequestLog, RequestOutcome};

/// The `status` column's three values.
///
/// Deliberately not an enum column: it is `TEXT` in the schema, and a writer holding only
/// the enum could not record a fourth value added by a later surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestStatus {
    /// The provider answered.
    Success,
    /// Nothing usable came back.
    Failed,
    /// Refused by a rate limit.
    RateLimited,
}

impl RequestStatus {
    /// The stored spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Failed => "failed",
            Self::RateLimited => "rate_limited",
        }
    }

    /// Parse a stored spelling. Unknown values are `None`, not a guess.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "success" => Some(Self::Success),
            "failed" => Some(Self::Failed),
            "rate_limited" => Some(Self::RateLimited),
            _ => None,
        }
    }
}

/// How the request actually resolved, as far as this crate can name it.
///
/// Six of the seven stored spellings are documented. The seventh — the one a gateway
/// **policy refusal** is recorded under — lives in `wp-api`'s policy path and is not
/// written down anywhere this crate can read, so [`StreamOutcome::parse`] returns `None`
/// for it and the row keeps the raw string. Inventing a spelling here would be the kind
/// of guess that only shows up in a dashboard nobody re-reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamOutcome {
    /// Streaming path, incremental text arrived.
    Streamed,
    /// Streaming path, only tools or reasoning were produced.
    StreamedNoText,
    /// A streaming request served by the buffered path.
    Fallback,
    /// The caller asked for a buffered reply.
    Buffered,
    /// Answered from the prompt cache: zero tokens, zero cost, zero TTFT.
    CacheHit,
    /// The caller disconnected; recorded as 499.
    ClientAbort,
}

impl StreamOutcome {
    /// The stored spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Streamed => "streamed",
            Self::StreamedNoText => "streamed_no_text",
            Self::Fallback => "fallback",
            Self::Buffered => "buffered",
            Self::CacheHit => "cache_hit",
            Self::ClientAbort => "client_abort",
        }
    }

    /// Parse a stored spelling. Unrecognised values are `None`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "streamed" => Some(Self::Streamed),
            "streamed_no_text" => Some(Self::StreamedNoText),
            "fallback" => Some(Self::Fallback),
            "buffered" => Some(Self::Buffered),
            "cache_hit" => Some(Self::CacheHit),
            "client_abort" => Some(Self::ClientAbort),
            _ => None,
        }
    }
}

/// One row of `requests`.
#[derive(Debug, Clone, FromRow)]
pub struct RequestRow {
    /// Row id.
    pub id: String,
    /// Owning user. A cascade delete here means deleting a user deletes their
    /// usage history, which is the one leak the audit trail does not cover.
    pub user_id: String,
    /// Provider id, as stored text.
    pub provider: String,
    /// The model that actually ran, after alias resolution.
    pub model: String,
    /// Prompt tokens.
    pub input_tokens: i32,
    /// Completion tokens.
    pub output_tokens: i32,
    /// Provider-reported prompt-cache reads.
    pub cache_read_tokens: i32,
    /// Provider-reported prompt-cache writes.
    pub cache_write_tokens: i32,
    /// Cost in USD.
    pub cost: f64,
    /// True when no catalog price matched, so `cost` is 0 and not an estimate.
    pub unpriced: bool,
    /// Total wall time.
    pub latency_ms: i32,
    /// Time to first visible token. See the module doc.
    pub ttft_ms: Option<i32>,
    /// `success` | `failed` | `rate_limited`.
    pub status: String,
    /// HTTP-style status for the row: 200 on success, otherwise the status the
    /// caller saw. Null on rows written before failures were recorded.
    pub status_code: Option<i32>,
    /// Error text, truncated by the writer.
    pub error: Option<String>,
    /// The key used, when one was. **Soft reference**: no foreign key.
    pub gateway_key_id: Option<String>,
    /// The presented key's display prefix, so the row still identifies the
    /// credential after the key row is gone.
    pub gateway_key_prefix: Option<String>,
    /// Client `User-Agent`.
    pub user_agent: Option<String>,
    /// Client address, as the proxy saw it.
    pub client_ip: Option<String>,
    /// True when the caller asked for a stream, whatever came back.
    pub stream_requested: Option<bool>,
    /// How it resolved, as a stored string. See [`StreamOutcome`].
    pub outcome: Option<String>,
    /// Accounts the router tried before one answered. Above 1 means a dead
    /// account was paid for.
    pub upstream_attempts: Option<i32>,
    /// Requests made against an account it had been quarantined for.
    pub quarantined_skips: Option<i32>,
    /// When the request happened. **CamelCase column, quoted in raw SQL.**
    pub timestamp: NaiveDateTime,
}

impl RequestRow {
    /// The status column as a typed value, or an error when it is not one of the
    /// three documented spellings.
    pub fn status_kind(&self) -> Result<RequestStatus> {
        RequestStatus::parse(&self.status).ok_or_else(|| Error::InvalidValue {
            what: "requests.status",
            value: self.status.clone(),
        })
    }

    /// Project the row onto the wire type.
    ///
    /// The outcome mapping is the only judgement here, and it is deliberately
    /// narrow:
    ///
    /// - `success` plus `outcome = "cache_hit"` is [`RequestOutcome::CacheHit`];
    ///   any other success is [`RequestOutcome::Success`].
    /// - `outcome = "client_abort"` is [`RequestOutcome::ClientAbort`].
    /// - everything else is [`RequestOutcome::Failed`].
    ///
    /// [`RequestOutcome::Refused`] is **not** produced. A gateway policy refusal is
    /// a 4xx that was never sent upstream, and the row does not distinguish it from
    /// an upstream 429 — inferring one from `status_code` would label a provider's
    /// rate limit as the gateway's own refusal, which is the exact mislabelling
    /// that makes a client discard a working key. When `wp-api` starts recording
    /// the refusal spelling, it goes in this function and nowhere else.
    pub fn into_domain(self) -> Result<RequestLog> {
        let provider: Option<ProviderName> = match self.provider.as_str() {
            "" => None,
            other => Some(other.parse()?),
        };
        let outcome = if self.status == RequestStatus::Success.as_str() {
            if self.outcome.as_deref() == Some(StreamOutcome::CacheHit.as_str()) {
                RequestOutcome::CacheHit
            } else {
                RequestOutcome::Success
            }
        } else if self.outcome.as_deref() == Some(StreamOutcome::ClientAbort.as_str()) {
            RequestOutcome::ClientAbort
        } else {
            RequestOutcome::Failed
        };
        Ok(RequestLog {
            id: self.id,
            user_id: self.user_id,
            provider,
            model: self.model,
            input_tokens: u32::try_from(self.input_tokens).unwrap_or(0),
            output_tokens: u32::try_from(self.output_tokens).unwrap_or(0),
            cache_read_tokens: u32::try_from(self.cache_read_tokens).unwrap_or(0),
            cache_write_tokens: u32::try_from(self.cache_write_tokens).unwrap_or(0),
            cost: self.cost,
            unpriced: self.unpriced,
            ttft_ms: self.ttft_ms.and_then(|v| u32::try_from(v).ok()),
            latency_ms: u32::try_from(self.latency_ms).unwrap_or(0),
            // The row keeps the exact status the caller saw; a null one is derived
            // from the outcome, which is the documented fallback for old rows.
            status_code: self
                .status_code
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or_else(|| outcome.status_code()),
            outcome,
            upstream_attempts: u32::try_from(self.upstream_attempts.unwrap_or(1)).unwrap_or(1),
            error: self.error,
            timestamp: iso_from_column(self.timestamp),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(status: &str, outcome: Option<&str>, status_code: Option<i32>) -> RequestRow {
        RequestRow {
            id: "q1".into(),
            user_id: "u1".into(),
            provider: "openai".into(),
            model: "gpt-4o".into(),
            input_tokens: 10,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost: 0.5,
            unpriced: false,
            latency_ms: 900,
            ttft_ms: Some(120),
            status: status.into(),
            status_code,
            error: None,
            gateway_key_id: None,
            gateway_key_prefix: None,
            user_agent: None,
            client_ip: None,
            stream_requested: Some(true),
            outcome: outcome.map(Into::into),
            upstream_attempts: Some(1),
            quarantined_skips: None,
            timestamp: crate::test_support::epoch(),
        }
    }

    /// A cache hit is its own outcome even though it is a 200. Folding it into
    /// `Success` is how Cost/Usage double-counts a call that cost nothing.
    #[test]
    fn a_cache_hit_is_not_a_plain_success() {
        let hit = row("success", Some("cache_hit"), Some(200)).into_domain().unwrap();
        assert_eq!(hit.outcome, RequestOutcome::CacheHit);
        let plain = row("success", Some("streamed"), Some(200)).into_domain().unwrap();
        assert_eq!(plain.outcome, RequestOutcome::Success);
    }

    /// A client abort is recorded as 499 and must not read as a provider failure.
    #[test]
    fn a_client_abort_keeps_its_own_outcome_and_status() {
        let aborted = row("failed", Some("client_abort"), Some(499)).into_domain().unwrap();
        assert_eq!(aborted.outcome, RequestOutcome::ClientAbort);
        assert_eq!(aborted.status_code, 499);
    }

    /// A row written before `status_code` existed derives it from the outcome
    /// rather than reporting a null status as success.
    #[test]
    fn a_null_status_code_is_derived_from_the_outcome() {
        let old = row("failed", None, None).into_domain().unwrap();
        assert_eq!(old.outcome, RequestOutcome::Failed);
        assert_eq!(old.status_code, RequestOutcome::Failed.status_code());
    }

    /// The timestamp column reaches the wire as an ISO instant, not a bare number.
    #[test]
    fn the_timestamp_is_an_iso_instant() {
        assert_eq!(
            row("success", None, Some(200)).into_domain().unwrap().timestamp,
            "1970-01-01T00:00:00.000Z"
        );
    }

    /// The documented spellings parse; an unknown one stays `None` rather than
    /// becoming a silently wrong variant.
    #[test]
    fn the_stored_spellings_parse_and_an_unknown_one_does_not() {
        assert_eq!(RequestStatus::parse("rate_limited"), Some(RequestStatus::RateLimited));
        assert_eq!(StreamOutcome::parse("streamed_no_text"), Some(StreamOutcome::StreamedNoText));
        assert!(StreamOutcome::parse("refused_by_policy").is_none());
        assert!(RequestStatus::parse("500").is_none());
    }
}
