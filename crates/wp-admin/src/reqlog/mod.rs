//! The request log row: one writer, and the two paths that must not disagree with it.
//!
//! Ported from `apps/api/src/services/request-log.ts`, minus the queue (which is
//! [`flush`]) and minus the replay body (which belongs to `wp-features`, because only the
//! code holding the `ChatRequest` knows which fields describe the request rather than this
//! transport).
//!
//! ## `record_request` is the SINGLE writer
//!
//! One function, deliberately. When several paths wrote the row, a streamed request that
//! fell back to the buffered path wrote **two** rows and Cost/Usage counted the call twice;
//! when the failure path wrote its own row, the columns it forgot were exactly the
//! attribution columns nobody noticed were always empty. Routing every outcome through
//! [`to_new_request`] means a failure or abort path cannot leak a row the success path
//! suppresses, and the column list is written once.
//!
//! ## The three outcomes that look like each other
//!
//! | case | tokens | cost | ttft | status | outcome |
//! |---|---|---|---|---|---|
//! | success | as reported | computed | as reported | 200 | `streamed`/`buffered`/… |
//! | **cache hit** | **0** | **0** | **Some(0)** | 200 | `cache_hit` |
//! | failure | **0** | **0** | as reported | 502 (or the code seen) | `streamed`/… |
//! | **client abort** | **0** | 0 | as reported | **499** | `client_abort` |
//!
//! A cache hit is a 200 that cost nothing, and folding it into `success` is how Cost/Usage
//! double-counts a call that was free. A client abort is recorded as 499 so it is
//! distinguishable from a provider failure in every aggregate.
//!
//! ## No price lookup happens here
//!
//! The price snapshot is a database read, and this crate holds no pool. [`RequestLogEntry`]
//! carries the [`Cost`] the caller resolved, and an unpriced call arrives as
//! `Cost::UNPRICED` — `0` with the flag, never an estimate.

pub mod attribution;
pub mod flush;

use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use wp_db::models::request::{RequestStatus, StreamOutcome};
use wp_db::queries::request_log::NewRequest;
use wp_types::{ProviderName, TokenUsage};

pub use attribution::{
    account_to_touch, failure_dedupe_key, should_notify_failure, truncate, Attribution,
    ERROR_MAX_BYTES, USER_AGENT_MAX_BYTES,
};
pub use flush::{Queue, QueueStats, DEFAULT_QUEUE_MAX};

use crate::pricing::Cost;
use crate::Error;

/// Everything one usage row needs.
///
/// Owned, because the queue outlives the request that produced it: a borrowed entry would
/// tie a background write to a stack frame that is already gone.
#[derive(Debug, Clone, PartialEq)]
pub struct RequestLogEntry {
    /// Owning user: the key's owner, or the dashboard user.
    pub user_id: String,
    /// Which provider served it.
    pub provider: ProviderName,
    /// The model that actually ran, after alias resolution.
    pub model: String,
    /// What the provider reported.
    pub usage: TokenUsage,
    /// What it cost, resolved by the caller from the price snapshot.
    pub cost: Cost,
    /// Total wall time.
    pub latency_ms: u32,
    /// Time to first visible token. `None` for a buffered call, which is the only proof a
    /// provider actually streamed.
    pub ttft_ms: Option<u32>,
    /// How it ended, as the stored status.
    pub status: RequestStatus,
    /// The status the caller saw. `None` derives one from the status and outcome.
    pub status_code: Option<u16>,
    /// Error text, when there was one.
    pub error: Option<String>,
    /// The account that served it, so `lastUsedAt` can be touched in the same job.
    pub account_id: Option<String>,
    /// Did the caller ask for a stream, independent of what came back.
    pub stream_requested: Option<bool>,
    /// How it resolved. Drives the two special cases above.
    pub outcome: Option<StreamOutcome>,
    /// Accounts tried before one answered. Above 1 means a dead account was paid for.
    pub upstream_attempts: Option<u32>,
    /// Requests made against an account it had been benched for.
    pub quarantined_skips: Option<u32>,
    /// Who made the call.
    pub attribution: Attribution,
    /// A `noLog` key: no usage row at all.
    pub no_log: bool,
    /// When it happened, supplied rather than defaulted: logging is queued, so a database
    /// default would record when the row was written.
    pub timestamp: NaiveDateTime,
}

impl RequestLogEntry {
    /// A successful, unpriced entry for `user_id` / `provider` / `model`.
    pub fn new(
        user_id: &str,
        provider: ProviderName,
        model: &str,
        timestamp: NaiveDateTime,
    ) -> Self {
        Self {
            user_id: user_id.to_owned(),
            provider,
            model: model.to_owned(),
            usage: TokenUsage::default(),
            cost: Cost::UNPRICED,
            latency_ms: 0,
            ttft_ms: None,
            status: RequestStatus::Success,
            status_code: None,
            error: None,
            account_id: None,
            stream_requested: None,
            outcome: None,
            upstream_attempts: None,
            quarantined_skips: None,
            attribution: Attribution::none(),
            no_log: false,
            timestamp,
        }
    }

    /// The usage counts this row will store, after the zeroing rules.
    fn stored_usage(&self) -> StoredUsage {
        if self.outcome == Some(StreamOutcome::CacheHit) {
            return StoredUsage {
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
                cost: 0.0,
                unpriced: false,
                ttft_ms: Some(0),
            };
        }
        if self.status != RequestStatus::Success {
            // A failed attempt bills nothing. The row is kept for visibility, not for
            // spend accounting.
            return StoredUsage {
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
                cost: 0.0,
                unpriced: false,
                ttft_ms: self.ttft_ms,
            };
        }
        StoredUsage {
            input: self.usage.input_tokens,
            output: self.usage.output_tokens,
            cache_read: self.usage.cache_read_tokens.unwrap_or(0),
            cache_write: self.usage.cache_write_tokens.unwrap_or(0),
            cost: self.cost.cost,
            unpriced: self.cost.unpriced,
            ttft_ms: self.ttft_ms,
        }
    }
}

/// The columns the zeroing rules decide.
struct StoredUsage {
    input: u32,
    output: u32,
    cache_read: u32,
    cache_write: u32,
    cost: f64,
    unpriced: bool,
    ttft_ms: Option<u32>,
}

/// The status code this row records.
///
/// A supplied code wins: it is what the caller actually saw. Otherwise an abort is 499 —
/// distinct from every provider failure — and the three stored statuses map to their
/// documented codes.
fn resolved_status_code(entry: &RequestLogEntry) -> u16 {
    if let Some(code) = entry.status_code {
        return code;
    }
    if entry.outcome == Some(StreamOutcome::ClientAbort) {
        return 499;
    }
    match entry.status {
        RequestStatus::Success => 200,
        RequestStatus::Failed => 502,
        RequestStatus::RateLimited => 429,
    }
}

/// The row this entry writes, or `None` when the key asked not to be logged.
///
/// One function for every outcome, which is what makes the suppression uniform: a `noLog`
/// key writes nothing whether the request succeeded, failed or was aborted.
pub fn to_new_request(entry: &RequestLogEntry) -> Option<NewRequest<'_>> {
    if entry.no_log {
        return None;
    }
    let stored = entry.stored_usage();
    Some(NewRequest {
        user_id: entry.user_id.as_str(),
        provider: entry.provider.as_str(),
        model: entry.model.as_str(),
        input_tokens: stored.input,
        output_tokens: stored.output,
        cache_read_tokens: stored.cache_read,
        cache_write_tokens: stored.cache_write,
        cost: stored.cost,
        unpriced: stored.unpriced,
        latency_ms: entry.latency_ms,
        ttft_ms: stored.ttft_ms,
        status: entry.status,
        status_code: Some(resolved_status_code(entry)),
        error: entry
            .error
            .as_deref()
            .map(|text| truncate(text, ERROR_MAX_BYTES)),
        gateway_key_id: entry.attribution.gateway_key_id.as_deref(),
        gateway_key_prefix: entry.attribution.gateway_key_prefix.as_deref(),
        user_agent: entry.attribution.user_agent_for_storage(),
        client_ip: entry.attribution.client_ip.as_deref(),
        stream_requested: entry.stream_requested,
        outcome: entry.outcome.map(StreamOutcome::as_str),
        upstream_attempts: entry.upstream_attempts,
        quarantined_skips: entry.quarantined_skips,
        timestamp: entry.timestamp,
    })
}

/// The outcome of [`RowSink::insert_batch`].
///
/// The outer `Err` means the whole batch statement failed before any row was written, so
/// the caller may retry its rows one at a time. An `Ok` carries one result per row, in the
/// order given to `insert_batch`.
pub type BatchOutcome = Result<Vec<Result<String, Error>>, Error>;

/// Where a usage row goes.
///
/// A trait rather than a `PgPool` for the same reason as every other injection point in
/// this crate: a test must be able to assert on the row without a database, and "which
/// statement performs the insert" is `wp-db`'s decision.
pub trait RowSink {
    /// Insert one row and return its id.
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>>;

    /// Insert rows in order, isolating each row's result.
    ///
    /// The default writes them one at a time through [`RowSink::insert`], so a sink that
    /// only implements that method still works. A sink that can issue one multi-row
    /// statement overrides this and returns an outer `Err` only when the batch wrote
    /// nothing, which lets the caller fall back to [`RowSink::insert`] per row without
    /// duplicating a row that already landed.
    fn insert_batch<'a>(
        &'a self,
        rows: Vec<NewRequest<'a>>,
    ) -> BoxFuture<'a, BatchOutcome>
    where
        Self: Sync,
    {
        Box::pin(async move {
            let mut results = Vec::with_capacity(rows.len());
            for row in rows {
                results.push(self.insert(row).await);
            }
            Ok(results)
        })
    }
}

/// Write one usage row.
///
/// The **single writer**. Returns the row id, or `None` when the key asked not to be
/// logged. Never called inline in a streaming generator: awaiting it before the terminal
/// frame means the client's stream cannot close until the database has answered.
pub async fn record(sink: &dyn RowSink, entry: &RequestLogEntry) -> Result<Option<String>, Error> {
    match to_new_request(entry) {
        None => Ok(None),
        Some(row) => sink.insert(row).await.map(Some),
    }
}

#[cfg(test)]
mod tests;
