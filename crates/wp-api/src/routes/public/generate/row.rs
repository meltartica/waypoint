//! The usage row: one constructor for every outcome.
//!
//! Split from [`super`] at the 300-line budget. One constructor, deliberately: a failure path
//! that built its own entry forgot exactly the attribution columns nobody noticed were always
//! empty (`wp-admin`'s doc comment on `record_request` makes the same point).
//!
//! ## Why a completed turn is a [`Report`]
//!
//! The six facts a success row needs are not independent — the outcome decides whether a
//! `ttft_ms` is even meaningful, and `attempts` is the count that explains a slow turn. As
//! six positional arguments, the two `Option`s sat next to each other in every call and the
//! compiler accepted them in either order (`ttft_ms` and `account_id` are both
//! `Option<…>`, and `Some(0)` reads as either). Named fields make the call site say what it
//! means, and `buffered()` / `streamed()` keep the two shapes from being spelled by hand.

use std::time::Instant;

use wp_admin::pricing::{compute_cost, Cost, UsageCounters};
use wp_admin::reqlog::{to_new_request, RequestLogEntry};
use wp_db::models::request::{RequestStatus, StreamOutcome};
use wp_types::{Caller, ProviderName, TokenUsage};

use super::Failure;
use crate::state::AppState;

/// What a completed generation has to say for itself.
pub struct Report {
    /// Who actually served it, which may differ from who the caller asked for.
    pub provider: ProviderName,
    /// Every round's usage summed.
    pub usage: TokenUsage,
    /// Milliseconds to the first visible token; `None` for a buffered turn, which has no
    /// first delta to time.
    pub ttft_ms: Option<u32>,
    /// Whether the caller received a stream or one buffered body.
    pub outcome: StreamOutcome,
    /// The account whose credential paid, when there was one.
    pub account_id: Option<String>,
    /// How many upstream attempts the turn cost.
    pub attempts: Option<u32>,
}

impl Report {
    /// A buffered turn: one provider call, no first delta, so no TTFT.
    pub fn buffered(provider: ProviderName, usage: TokenUsage, attempts: Option<u32>) -> Self {
        Self {
            provider,
            usage,
            ttft_ms: None,
            outcome: StreamOutcome::Buffered,
            account_id: None,
            attempts,
        }
    }
}

/// The usage row, built once for every outcome.
///
/// One constructor, deliberately: a failure path that built its own entry forgot exactly
/// the attribution columns nobody noticed were always empty (`wp-admin`'s doc comment on
/// `record_request`).
pub struct Row {
    /// Who to bill.
    pub caller: Caller,
    /// The model the caller asked for, replaced by the served one when there is one.
    pub model: String,
    /// Whether the caller asked for a stream, independent of what came back.
    pub stream_requested: bool,
    /// When the request started.
    pub started: Instant,
}

impl Row {
    /// A row for this request.
    pub fn new(caller: &Caller, model: &str, stream_requested: bool) -> Self {
        Self {
            caller: caller.clone(),
            model: model.to_owned(),
            stream_requested,
            started: Instant::now(),
        }
    }

    /// Write a row for a completed generation.
    pub async fn success(&self, state: &AppState, report: Report) {
        self.write(state, report, Some(200), None).await;
    }

    /// Write a row for a failed or aborted request.
    pub async fn failed(&self, state: &AppState, failure: &Failure) {
        let outcome = if failure.aborted {
            StreamOutcome::ClientAbort
        } else if self.stream_requested {
            StreamOutcome::Fallback
        } else {
            StreamOutcome::Buffered
        };
        let report = Report {
            provider: ProviderName::Openai,
            usage: TokenUsage::default(),
            ttft_ms: None,
            outcome,
            account_id: None,
            attempts: None,
        };
        self.write(state, report, Some(failure.status), Some(failure.message.clone()))
            .await;
    }

    /// The single insert. A row is never worth failing a reply over.
    async fn write(
        &self,
        state: &AppState,
        report: Report,
        status_code: Option<u16>,
        error: Option<String>,
    ) {
        let mut entry = RequestLogEntry::new(
            &self.caller.user_id,
            report.provider,
            &self.model,
            chrono::Local::now().naive_local(),
        );
        entry.usage = report.usage;
        entry.cost = Cost::UNPRICED;
        if status_code.is_some_and(|code| code < 400) {
            let usage = UsageCounters {
                input_tokens: report.usage.input_tokens,
                output_tokens: report.usage.output_tokens,
                cache_read_tokens: report.usage.cache_read_tokens.unwrap_or(0),
                cache_write_tokens: report.usage.cache_write_tokens.unwrap_or(0),
            };
            // A read failure is recorded as unpriced, like a missing catalogue row: a
            // usage write is never worth failing an answer the caller already received.
            let price = state
                .admin
                .prices
                .lookup(report.provider, &self.model)
                .await
                .ok()
                .flatten();
            entry.cost = compute_cost(price.as_ref(), report.provider, &usage);
        }
        entry.latency_ms = self.started.elapsed().as_millis() as u32;
        entry.ttft_ms = report.ttft_ms;
        entry.status = if status_code.is_some_and(|code| code < 400) {
            RequestStatus::Success
        } else {
            RequestStatus::Failed
        };
        entry.status_code = status_code;
        entry.error = error;
        entry.account_id = report.account_id;
        entry.stream_requested = Some(self.stream_requested);
        entry.outcome = Some(report.outcome);
        entry.upstream_attempts = report.attempts;
        entry.no_log = self.caller.no_log;
        if let Some(queue) = &state.admin.row_queue {
            if !entry.no_log {
                queue.enqueue(entry);
            }
            return;
        }
        // `insert` on the `Send + Sync` object rather than `record(&dyn RowSink, ..)`: the
        // coercion to a plain trait object drops the auto traits and makes the future
        // non-`Send`, which a handler cannot await.
        if let Some(row) = to_new_request(&entry) {
            if let Err(err) = state.admin.rows.insert(row).await {
                tracing::warn!(%err, "could not record a usage row");
            }
        }
    }
}
