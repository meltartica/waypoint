//! Tests for the background request-log writer.

mod batch;

use super::*;
use futures::future::BoxFuture;
use wp_admin::Error;
use wp_admin::reqlog::RequestLogEntry;
use wp_db::queries::request_log::NewRequest;
use wp_types::ProviderName;

fn entry(model: &str) -> RequestLogEntry {
    RequestLogEntry::new(
        "u1",
        ProviderName::Openai,
        model,
        chrono::Local::now().naive_local(),
    )
}

/// Waits on `release` for each row, so a test can hold the single writer in flight.
struct GateSink {
    rows: Mutex<Vec<String>>,
    entered: Arc<tokio::sync::Semaphore>,
    release: Arc<tokio::sync::Semaphore>,
}

impl GateSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            rows: Mutex::new(Vec::new()),
            entered: Arc::new(tokio::sync::Semaphore::new(0)),
            release: Arc::new(tokio::sync::Semaphore::new(0)),
        })
    }

    async fn wait_entered(&self) {
        self.entered
            .acquire()
            .await
            .expect("entered is never closed")
            .forget();
    }

    fn release(&self, count: usize) {
        self.release.add_permits(count);
    }

    fn rows(&self) -> Vec<String> {
        lock(&self.rows).clone()
    }
}

impl RowSink for GateSink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        let model = row.model.to_owned();
        let entered = &self.entered;
        let release = &self.release;
        let rows = &self.rows;
        Box::pin(async move {
            entered.add_permits(1);
            let _permit = release.acquire().await.expect("release is never closed");
            lock(rows).push(model.clone());
            Ok(model)
        })
    }
}

/// A sink that refuses one model and records the rest.
struct FailingSink {
    bad: &'static str,
    rows: Mutex<Vec<String>>,
}

impl RowSink for FailingSink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        let model = row.model.to_owned();
        let bad = self.bad;
        let rows = &self.rows;
        Box::pin(async move {
            if model == bad {
                return Err(Error::Unavailable {
                    what: format!("insert failed for {model}"),
                });
            }
            lock(rows).push(model.clone());
            Ok(model)
        })
    }
}

#[tokio::test]
async fn a_blocked_write_does_not_block_enqueue_or_reorder_rows() {
    let sink = GateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));

    assert!(queue.enqueue(entry("first")));
    sink.wait_entered().await;
    assert!(queue.enqueue(entry("second")));
    assert!(queue.enqueue(entry("third")));
    assert_eq!(lock(&queue.shared.queue).pending(), 2);

    sink.release(3);
    let report = queue.shutdown().await;
    assert_eq!(sink.rows(), ["first", "second", "third"]);
    assert_eq!(report.stats.pending, 0);
    assert_eq!(report.stats.written, 3);
    assert!(!report.timed_out);
    assert!(!queue.enqueue(entry("late")));
}

#[tokio::test]
async fn a_full_queue_drops_the_overflow_without_wedging() {
    let sink = GateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 1, Duration::from_secs(1));

    assert!(queue.enqueue(entry("blocked")));
    sink.wait_entered().await;
    assert!(queue.enqueue(entry("queued")));
    assert!(!queue.enqueue(entry("overflow")));

    let stats = lock(&queue.shared.queue).stats();
    assert_eq!(stats.pending, 1);
    assert_eq!(stats.dropped, 1);
    assert_eq!(stats.warnings, 1);

    sink.release(2);
    let report = queue.shutdown().await;
    assert_eq!(sink.rows(), ["blocked", "queued"]);
    assert_eq!(report.stats.pending, 0);
    assert_eq!(report.stats.written, 2);
    assert_eq!(report.stats.dropped, 1);
}

#[tokio::test]
async fn shutdown_waits_for_in_flight_and_drains_the_rest() {
    let sink = GateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));

    assert!(queue.enqueue(entry("a")));
    assert!(queue.enqueue(entry("b")));
    assert!(queue.enqueue(entry("c")));
    sink.wait_entered().await;

    let stopper = {
        let queue = queue.clone();
        tokio::spawn(async move { queue.shutdown().await })
    };
    tokio::task::yield_now().await;
    assert_eq!(sink.rows(), Vec::<String>::new(), "the sink is still blocked");
    sink.release(3);
    let report = stopper.await.expect("shutdown task");
    assert_eq!(sink.rows(), ["a", "b", "c"]);
    assert_eq!(report.stats.written, 3);
    assert_eq!(report.stats.pending, 0);
    assert!(!report.timed_out);
}

#[tokio::test]
async fn a_failed_row_is_skipped_and_the_next_row_still_writes() {
    let sink = Arc::new(FailingSink {
        bad: "bad",
        rows: Mutex::new(Vec::new()),
    });
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));
    assert!(queue.enqueue(entry("bad")));
    assert!(queue.enqueue(entry("good")));

    let report = queue.shutdown().await;
    assert_eq!(lock(&sink.rows).clone(), ["good"]);
    assert_eq!(report.failed, 1);
    assert_eq!(report.stats.written, 1);
    assert_eq!(report.stats.pending, 0);
}

#[tokio::test]
async fn shutdown_timeout_aborts_a_stuck_flusher() {
    let sink = GateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_millis(20));

    assert!(queue.enqueue(entry("blocked")));
    sink.wait_entered().await;
    assert!(queue.enqueue(entry("pending")));

    let report = tokio::time::timeout(Duration::from_secs(1), queue.shutdown())
        .await
        .expect("shutdown obeys its drain budget");
    assert!(report.timed_out);
    assert_eq!(report.stats.pending, 1);
    assert_eq!(sink.rows(), Vec::<String>::new());
}
