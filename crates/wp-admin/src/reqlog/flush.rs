//! The bounded queue in front of the single writer.
//!
//! Ported from the queue in `apps/api/src/services/request-log.ts`. Logging used to be
//! `await`ed **inside** the streaming generator, before the route emitted its terminal
//! frame, so a client's stream could not close until the database had been written to
//! twice. None of that needs to be in front of the user: the answer is already generated
//! and the caller is waiting on nothing but us.
//!
//! ## The three properties, each of which was learned
//!
//! - **Bounded.** The queue refuses work past [`DEFAULT_QUEUE_MAX`] and counts what it
//!   dropped. An unbounded queue is a memory leak with a nice name; refusing is the honest
//!   failure, and the drop is reported rather than hidden.
//! - **Sequential.** One write at a time keeps the connection pool free for the requests
//!   actually serving a caller, and a few milliseconds per insert is far more throughput
//!   than this gateway produces.
//! - **Flushed on shutdown, within a deadline.** Otherwise every stop loses the last few
//!   rows and a redeploy quietly clips the tail off the request log. A timeout is **not** an
//!   error: the process is stopping, and losing the tail beats hanging a container restart.
//!
//! ## A failed row cannot wedge the queue
//!
//! The drain loop catches a failure, counts it, and continues. One bad row stopping the
//! loop would strand every later row behind it — and the row that failed would be retried
//! forever rather than reported.
//!
//! ## What is deliberately lost
//!
//! A hard crash (SIGKILL, power loss) loses whatever was queued. That is the right way
//! round: the request log is for visibility, and blocking a user's answer on it is not.

use std::collections::VecDeque;

use chrono::NaiveDateTime;

use super::{record, RequestLogEntry, RowSink};
use crate::Clock;

/// How many entries may wait. Past this, logging is dropped, not queued.
pub const DEFAULT_QUEUE_MAX: usize = 500;

/// Counters for a health endpoint or a test.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueStats {
    /// Entries still waiting.
    pub pending: usize,
    /// Rows written since the queue was created.
    pub written: u64,
    /// Entries refused because the queue was full.
    pub dropped: u64,
    /// How many times the drop was reported, so it is logged once per episode.
    pub warnings: u64,
}

/// What one drain did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DrainReport {
    /// Rows written.
    pub written: u64,
    /// Rows the sink rejected. Reported and skipped, never retried here.
    pub failed: u64,
}

/// What a flush did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flush {
    /// Everything queued was handed to the sink.
    Drained(DrainReport),
    /// The deadline arrived first. `remaining` is still queued and will be lost with the
    /// process.
    TimedOut {
        /// Entries still waiting.
        remaining: usize,
    },
}

/// The queue.
#[derive(Debug, Clone)]
pub struct Queue {
    pending: VecDeque<RequestLogEntry>,
    written: u64,
    dropped: u64,
    warnings: u64,
    max: usize,
}

impl Queue {
    /// A queue with an explicit bound.
    pub fn new(max: usize) -> Self {
        Self {
            pending: VecDeque::new(),
            written: 0,
            dropped: 0,
            warnings: 0,
            max,
        }
    }

    /// A queue with the documented bound.
    pub fn documented() -> Self {
        Self::new(DEFAULT_QUEUE_MAX)
    }

    /// Queue one entry. Returns `false` when the queue was full and the entry was dropped.
    ///
    /// The first drop of an episode increments [`QueueStats::warnings`]; later drops in the
    /// same episode do not. A warning per row would fill the log with the one fact it is
    /// trying to report.
    pub fn push(&mut self, entry: RequestLogEntry) -> bool {
        if self.pending.len() >= self.max {
            self.dropped += 1;
            if self.dropped == 1 {
                self.warnings += 1;
            }
            return false;
        }
        self.pending.push_back(entry);
        true
    }

    /// The counters.
    pub fn stats(&self) -> QueueStats {
        QueueStats {
            pending: self.pending.len(),
            written: self.written,
            dropped: self.dropped,
            warnings: self.warnings,
        }
    }

    /// How many entries are waiting.
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// Take the oldest waiting entry, if any.
    pub fn pop(&mut self) -> Option<RequestLogEntry> {
        self.pending.pop_front()
    }

    /// Count a popped entry as written, for a writer that awaits outside the queue lock.
    pub fn mark_written(&mut self) {
        self.written += 1;
    }

    /// Write everything queued, then resolve.
    pub async fn drain(&mut self, sink: &dyn RowSink) -> DrainReport {
        let mut report = DrainReport {
            written: 0,
            failed: 0,
        };
        while let Some(entry) = self.pending.pop_front() {
            match record(sink, &entry).await {
                Ok(_) => {
                    report.written += 1;
                    self.written += 1;
                }
                // Reported and skipped: one bad row must not stop the drain loop, or every
                // later row is stranded behind it.
                Err(_) => report.failed += 1,
            }
        }
        report
    }

    /// Drain within a deadline, for shutdown.
    ///
    /// The deadline is checked **before** each row, against the injected clock, so a slow
    /// sink cannot blow through it by one row and a test can drive it deterministically.
    pub async fn flush(
        &mut self,
        sink: &dyn RowSink,
        clock: &dyn Clock,
        deadline: NaiveDateTime,
    ) -> Flush {
        let mut report = DrainReport {
            written: 0,
            failed: 0,
        };
        while !self.pending.is_empty() {
            if clock.now() >= deadline {
                return Flush::TimedOut {
                    remaining: self.pending.len(),
                };
            }
            let entry = self.pending.pop_front().expect("checked above");
            match record(sink, &entry).await {
                Ok(_) => {
                    report.written += 1;
                    self.written += 1;
                }
                Err(_) => report.failed += 1,
            }
        }
        Flush::Drained(report)
    }
}

#[cfg(test)]
mod tests;
