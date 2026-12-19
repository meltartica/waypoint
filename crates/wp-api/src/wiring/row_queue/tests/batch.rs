//! Batching, fallback isolation and empty-drain tests for the request-log writer.

use super::*;
use std::sync::atomic::AtomicUsize;
use wp_admin::reqlog::BatchOutcome;

/// A batch-capable sink that holds its first batch and records every batch it receives.
struct BatchGateSink {
    batches: Mutex<Vec<Vec<String>>>,
    calls: AtomicUsize,
    entered: Arc<tokio::sync::Semaphore>,
    release: Arc<tokio::sync::Semaphore>,
}

impl BatchGateSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            batches: Mutex::new(Vec::new()),
            calls: AtomicUsize::new(0),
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

    fn release(&self) {
        self.release.add_permits(1);
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::Relaxed)
    }
}

impl RowSink for BatchGateSink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        let model = row.model.to_owned();
        Box::pin(async move { Ok(model) })
    }

    fn insert_batch<'a>(
        &'a self,
        rows: Vec<NewRequest<'a>>,
    ) -> BoxFuture<'a, BatchOutcome>
    where
        Self: Sync,
    {
        let models: Vec<String> = rows.iter().map(|row| row.model.to_owned()).collect();
        let first = self.calls.fetch_add(1, Ordering::Relaxed) == 0;
        let entered = &self.entered;
        let release = &self.release;
        let batches = &self.batches;
        Box::pin(async move {
            if first {
                entered.add_permits(1);
                release
                    .acquire()
                    .await
                    .expect("release is never closed")
                    .forget();
            }
            let ids: Vec<String> = models.iter().map(|_| "id".to_owned()).collect();
            lock(batches).push(models);
            Ok(ids.into_iter().map(Ok).collect())
        })
    }
}

/// A batch-capable sink whose whole-batch statement is rejected without writing a row;
/// its per-row path refuses one model and records the rest.
struct RejectingBatchSink {
    bad: &'static str,
    rows: Mutex<Vec<String>>,
    batch_calls: AtomicUsize,
}

impl RowSink for RejectingBatchSink {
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

    fn insert_batch<'a>(
        &'a self,
        rows: Vec<NewRequest<'a>>,
    ) -> BoxFuture<'a, BatchOutcome>
    where
        Self: Sync,
    {
        self.batch_calls.fetch_add(1, Ordering::Relaxed);
        let count = rows.len();
        Box::pin(async move {
            Err(Error::Unavailable {
                what: format!("batch of {count} rejected"),
            })
        })
    }
}

#[tokio::test]
async fn rows_are_written_in_bounded_fifo_batches() {
    let sink = BatchGateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 1000, Duration::from_secs(1));

    assert!(queue.enqueue(entry("m0")));
    sink.wait_entered().await;
    let rest = MAX_BATCH_ROWS + 5;
    for index in 1..=rest {
        assert!(queue.enqueue(entry(&format!("m{index}"))));
    }
    sink.release();
    let report = queue.shutdown().await;

    let batches = lock(&sink.batches).clone();
    assert_eq!(batches.len(), 3);
    assert_eq!(batches[0], ["m0"]);
    assert_eq!(batches[1].len(), MAX_BATCH_ROWS);
    assert_eq!(batches[2].len(), 5);
    let flat: Vec<String> = batches.into_iter().flatten().collect();
    let expected: Vec<String> = (0..=rest).map(|index| format!("m{index}")).collect();
    assert_eq!(flat, expected);
    assert_eq!(sink.calls(), 3);
    assert_eq!(report.stats.written, (rest + 1) as u64);
    assert_eq!(report.stats.pending, 0);
    assert_eq!(report.failed, 0);
}

#[tokio::test]
async fn a_rejected_batch_falls_back_row_by_row_without_losing_neighbours() {
    let sink = Arc::new(RejectingBatchSink {
        bad: "bad",
        rows: Mutex::new(Vec::new()),
        batch_calls: AtomicUsize::new(0),
    });
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));
    for model in ["first", "bad", "last"] {
        assert!(queue.enqueue(entry(model)));
    }

    let report = queue.shutdown().await;
    assert_eq!(lock(&sink.rows).clone(), ["first", "last"]);
    assert!(sink.batch_calls.load(Ordering::Relaxed) >= 1);
    assert_eq!(report.stats.written, 2);
    assert_eq!(report.failed, 1);
    assert_eq!(report.stats.pending, 0);
}

#[tokio::test]
async fn the_default_batch_path_isolates_a_middle_bad_row_without_duplicating() {
    let sink = Arc::new(FailingSink {
        bad: "bad",
        rows: Mutex::new(Vec::new()),
    });
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));
    for model in ["good-before", "bad", "good-after"] {
        assert!(queue.enqueue(entry(model)));
    }

    let report = queue.shutdown().await;
    assert_eq!(
        lock(&sink.rows).clone(),
        ["good-before", "good-after"]
    );
    assert_eq!(report.stats.written, 2);
    assert_eq!(report.failed, 1);
}

#[tokio::test]
async fn draining_an_empty_queue_writes_nothing() {
    let sink = BatchGateSink::new();
    let queue = RowQueue::start_with(sink.clone(), 10, Duration::from_secs(1));

    let report = queue.shutdown().await;
    assert_eq!(sink.calls(), 0);
    assert_eq!(report.stats.written, 0);
    assert_eq!(report.failed, 0);
    assert_eq!(report.stats.pending, 0);
    assert!(!report.timed_out);
}
