//! Tests for the single writer: the zeroing rules and the status codes.

use super::*;
use chrono::NaiveDate;
use std::cell::RefCell;

#[derive(Debug, Clone, PartialEq)]
struct Captured {
    status: RequestStatus,
    status_code: u16,
    input: u32,
    output: u32,
    cache_read: u32,
    cost: f64,
    unpriced: bool,
    ttft: Option<u32>,
    outcome: Option<String>,
    user_agent: Option<String>,
}

#[derive(Default)]
struct CapturingSink {
    rows: RefCell<Vec<Captured>>,
}

impl RowSink for CapturingSink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        self.rows.borrow_mut().push(Captured {
            status: row.status,
            status_code: row.status_code.unwrap_or(0),
            input: row.input_tokens,
            output: row.output_tokens,
            cache_read: row.cache_read_tokens,
            cost: row.cost,
            unpriced: row.unpriced,
            ttft: row.ttft_ms,
            outcome: row.outcome.map(str::to_owned),
            user_agent: row.user_agent.map(str::to_owned),
        });
        Box::pin(async { Ok("row-1".to_owned()) })
    }
}

fn at() -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
}

fn successful() -> RequestLogEntry {
    let mut entry = RequestLogEntry::new("u1", ProviderName::Openai, "gpt-4o", at());
    entry.usage = TokenUsage::new(1_000, 500);
    entry.cost = Cost {
        cost: 0.25,
        unpriced: false,
    };
    entry.latency_ms = 2_000;
    entry.ttft_ms = Some(120);
    entry.outcome = Some(StreamOutcome::Streamed);
    entry.attribution.user_agent = Some("python-httpx/0.27".to_owned());
    entry
}

/// **The invariant.** `record_request` is the single writer, so every outcome passes
/// through one column list: a cache hit logs `cache_hit` with zero tokens, zero cost and
/// `ttft_ms: 0`, a client abort logs 499, and neither can leak a row the success path
/// suppresses.
#[tokio::test]
async fn record_request_is_the_single_writer_for_every_outcome() {
    let sink = CapturingSink::default();

    // Success: as reported.
    assert_eq!(record(&sink, &successful()).await.expect("written"), Some("row-1".to_owned()));

    // Cache hit: a 200 that cost nothing, with ttft 0 rather than NULL.
    let mut hit = successful();
    hit.outcome = Some(StreamOutcome::CacheHit);
    record(&sink, &hit).await.expect("written");

    // Provider failure: no tokens and no cost, because nothing was billed.
    let mut failed = successful();
    failed.status = RequestStatus::Failed;
    failed.outcome = Some(StreamOutcome::Fallback);
    failed.error = Some("upstream 502".to_owned());
    record(&sink, &failed).await.expect("written");

    // Client abort: a failed status, but its own code and outcome.
    let mut aborted = successful();
    aborted.status = RequestStatus::Failed;
    aborted.outcome = Some(StreamOutcome::ClientAbort);
    record(&sink, &aborted).await.expect("written");

    // A noLog key: nothing at all, on any path.
    let mut quiet = successful();
    quiet.no_log = true;
    assert_eq!(record(&sink, &quiet).await.expect("no error"), None);

    let rows = sink.rows.borrow();
    assert_eq!(rows.len(), 4, "the suppressed entry wrote no row");

    let success = &rows[0];
    assert_eq!(success.input, 1_000);
    assert_eq!(success.output, 500);
    assert_eq!(success.cost, 0.25);
    assert!(!success.unpriced);
    assert_eq!(success.ttft, Some(120));
    assert_eq!(success.status_code, 200);
    assert_eq!(success.outcome.as_deref(), Some("streamed"));
    assert_eq!(success.user_agent.as_deref(), Some("python-httpx/0.27"));

    let cache_hit = &rows[1];
    assert_eq!(cache_hit.outcome.as_deref(), Some("cache_hit"));
    assert_eq!(
        (cache_hit.input, cache_hit.output, cache_hit.cache_read, cache_hit.cost),
        (0, 0, 0, 0.0),
        "a cache hit bills nothing"
    );
    assert!(!cache_hit.unpriced, "free is not unknown");
    assert_eq!(cache_hit.ttft, Some(0), "zero, not NULL: it was served instantly");
    assert_eq!(cache_hit.status_code, 200);

    let failure = &rows[2];
    assert_eq!((failure.input, failure.output, failure.cost), (0, 0, 0.0));
    assert_eq!(failure.status, RequestStatus::Failed);
    assert_eq!(failure.status_code, 502);

    let abort = &rows[3];
    assert_eq!(abort.status_code, 499, "an abort is distinguishable from a 502");
    assert_eq!(abort.outcome.as_deref(), Some("client_abort"));
    assert_eq!((abort.input, abort.output, abort.cost), (0, 0, 0.0));
}

/// A supplied status code wins over the derived one, because it is what the caller saw.
#[test]
fn a_supplied_status_code_is_kept() {
    let mut entry = successful();
    entry.status = RequestStatus::RateLimited;
    entry.status_code = Some(429);
    assert_eq!(
        to_new_request(&entry).map(|row| row.status_code),
        Some(Some(429))
    );
    entry.status_code = None;
    assert_eq!(to_new_request(&entry).map(|row| row.status_code), Some(Some(429)));
}

/// An error string and a user agent are attacker-controlled input, and both are capped
/// on a character boundary so the writer cannot panic on the row it is recording.
#[test]
fn a_stored_error_and_user_agent_are_capped() {
    let mut entry = successful();
    entry.status = RequestStatus::Failed;
    entry.error = Some("é".repeat(400));
    entry.attribution.user_agent = Some("x".repeat(900));
    let row = to_new_request(&entry).expect("written");
    assert!(row.error.map(str::len).unwrap_or(0) <= ERROR_MAX_BYTES);
    assert_eq!(row.user_agent.map(str::len), Some(USER_AGENT_MAX_BYTES));
    assert_eq!(row.quarantined_skips, None, "an unset counter stays null, not zero");
}
