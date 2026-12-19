//! The background writer in front of the single request-log writer.
//!
//! `Row::write` enqueues [`RequestLogEntry`] here instead of awaiting the database on the
//! response tail. The existing [`Queue`] owns the bound and drop accounting; one worker task
//! drains it in order through [`RowSink::insert`]. Shutdown stops the queue to new rows and
//! waits a bounded time for the tail, so a stuck database cannot hang the container's exit.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::task::JoinHandle;
use wp_admin::reqlog::{
    to_new_request, Queue, QueueStats, RequestLogEntry, RowSink, DEFAULT_QUEUE_MAX,
};

/// How long shutdown waits for queued usage rows before abandoning the rest.
pub const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

/// What a shutdown left behind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownReport {
    /// Final queue counters.
    pub stats: QueueStats,
    /// Rows the sink rejected since the queue started.
    pub failed: u64,
    /// Whether the drain budget expired and the worker was aborted.
    pub timed_out: bool,
}

/// A bounded request-log queue and its dedicated flusher task.
pub struct RowQueue {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
    timeout: Duration,
}

struct Shared {
    queue: Mutex<Queue>,
    wake: Notify,
    stopping: AtomicBool,
    failed: AtomicU64,
    max: usize,
}

impl RowQueue {
    /// Start the production flusher with the documented bound and shutdown budget.
    pub fn start(sink: Arc<dyn RowSink + Send + Sync>) -> Arc<Self> {
        Self::start_with(sink, DEFAULT_QUEUE_MAX, SHUTDOWN_FLUSH_TIMEOUT)
    }

    fn start_with(
        sink: Arc<dyn RowSink + Send + Sync>,
        max: usize,
        timeout: Duration,
    ) -> Arc<Self> {
        let shared = Arc::new(Shared {
            queue: Mutex::new(Queue::new(max)),
            wake: Notify::new(),
            stopping: AtomicBool::new(false),
            failed: AtomicU64::new(0),
            max,
        });
        let worker_shared = shared.clone();
        let handle = tokio::spawn(async move { run(worker_shared, sink).await });
        Arc::new(Self {
            shared,
            worker: Mutex::new(Some(handle)),
            timeout,
        })
    }

    /// Queue one entry without awaiting. Returns `false` when dropped.
    pub fn enqueue(&self, entry: RequestLogEntry) -> bool {
        let (accepted, warned, stopping) = {
            let mut queue = lock(&self.shared.queue);
            if self.shared.stopping.load(Ordering::Acquire) {
                (false, false, true)
            } else {
                let before = queue.stats().warnings;
                let accepted = queue.push(entry);
                (accepted, queue.stats().warnings > before, false)
            }
        };
        if stopping {
            tracing::warn!(
                max = self.shared.max,
                "request log queue is stopping; dropped a usage row"
            );
            return false;
        }
        if !accepted && warned {
            let dropped = lock(&self.shared.queue).stats().dropped;
            tracing::warn!(
                max = self.shared.max,
                dropped,
                "request log queue is full; dropping usage rows"
            );
        }
        if accepted {
            self.shared.wake.notify_one();
        }
        accepted
    }

    /// Stop accepting rows, drain what is queued, and wait at most the shutdown budget.
    pub async fn shutdown(&self) -> ShutdownReport {
        {
            let _queue = lock(&self.shared.queue);
            self.shared.stopping.store(true, Ordering::Release);
        }
        self.shared.wake.notify_one();
        let handle = lock(&self.worker).take();
        let Some(mut handle) = handle else {
            return self.report(false);
        };
        let timed_out = match tokio::time::timeout(self.timeout, &mut handle).await {
            Ok(joined) => {
                if let Err(err) = joined {
                    tracing::warn!(%err, "request log queue worker ended with a join error");
                }
                false
            }
            Err(_) => {
                handle.abort();
                let _ = handle.await;
                true
            }
        };
        let report = self.report(timed_out);
        if timed_out || report.stats.pending > 0 {
            tracing::warn!(
                remaining = report.stats.pending,
                dropped = report.stats.dropped,
                failed = report.failed,
                timeout_ms = self.timeout.as_millis() as u64,
                "request log queue did not drain before shutdown"
            );
        }
        report
    }

    fn report(&self, timed_out: bool) -> ShutdownReport {
        ShutdownReport {
            stats: lock(&self.shared.queue).stats(),
            failed: self.shared.failed.load(Ordering::Relaxed),
            timed_out,
        }
    }
}

impl Drop for RowQueue {
    fn drop(&mut self) {
        if let Some(handle) = lock(&self.worker).take() {
            handle.abort();
        }
    }
}

async fn run(shared: Arc<Shared>, sink: Arc<dyn RowSink + Send + Sync>) {
    loop {
        let Some(batch) = take_batch(&shared) else {
            return;
        };
        if !batch.is_empty() {
            flush_batch(&shared, sink.as_ref(), &batch).await;
            continue;
        }
        if shared.stopping.load(Ordering::Acquire) {
            continue;
        }
        shared.wake.notified().await;
    }
}

/// Most queued rows one write carries. Keeps a multi-row `INSERT` well under
/// Postgres's bind-parameter ceiling while cutting round trips by up to this factor.
const MAX_BATCH_ROWS: usize = 64;

/// Pop the next FIFO batch, or `None` once shutdown has been requested and every queued
/// row has been popped.
fn take_batch(shared: &Shared) -> Option<Vec<RequestLogEntry>> {
    let mut queue = lock(&shared.queue);
    if shared.stopping.load(Ordering::Acquire) && queue.pending() == 0 {
        return None;
    }
    let limit = queue.pending().min(MAX_BATCH_ROWS);
    let mut batch = Vec::with_capacity(limit);
    while batch.len() < limit {
        match queue.pop() {
            Some(entry) => batch.push(entry),
            None => break,
        }
    }
    Some(batch)
}

/// Write one popped batch. A sink may settle rows individually, or reject the whole
/// batch without writing anything; only the latter is retried row by row so a row that
/// already landed in another sink's batch is never duplicated.
async fn flush_batch(
    shared: &Shared,
    sink: &(dyn RowSink + Send + Sync),
    entries: &[RequestLogEntry],
) {
    let mut active = Vec::with_capacity(entries.len());
    let mut rows = Vec::with_capacity(entries.len());
    for entry in entries {
        match to_new_request(entry) {
            Some(row) => {
                active.push(entry);
                rows.push(row);
            }
            None => lock(&shared.queue).mark_written(),
        }
    }
    if rows.is_empty() {
        return;
    }
    match sink.insert_batch(rows).await {
        Ok(results) => {
            debug_assert_eq!(results.len(), active.len(), "one result per row");
            for (entry, result) in active.into_iter().zip(results) {
                match result {
                    Ok(_) => lock(&shared.queue).mark_written(),
                    Err(err) => record_failure(shared, entry, &err),
                }
            }
        }
        Err(err) => {
            tracing::warn!(
                %err,
                rows = active.len(),
                "request log batch insert failed; retrying rows one at a time"
            );
            for entry in active {
                match write_entry(sink, entry).await {
                    Ok(()) => lock(&shared.queue).mark_written(),
                    Err(err) => record_failure(shared, entry, &err),
                }
            }
        }
    }
}

fn record_failure(shared: &Shared, entry: &RequestLogEntry, err: &wp_admin::Error) {
    shared.failed.fetch_add(1, Ordering::Relaxed);
    tracing::warn!(
        %err,
        provider = entry.provider.as_str(),
        model = %entry.model,
        "could not record a usage row"
    );
}

async fn write_entry(
    sink: &(dyn RowSink + Send + Sync),
    entry: &RequestLogEntry,
) -> Result<(), wp_admin::Error> {
    if let Some(row) = to_new_request(entry) {
        sink.insert(row).await?;
    }
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests;
