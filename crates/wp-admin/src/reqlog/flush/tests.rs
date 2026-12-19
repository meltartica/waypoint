//! Tests for the bounded queue and the shutdown flush.

use super::*;
use crate::reqlog::RowSink;
use crate::Error;
use chrono::NaiveDate;
use futures::future::BoxFuture;
use std::cell::{Cell, RefCell};
use wp_db::queries::request_log::NewRequest;
use wp_types::ProviderName;

fn at(seconds: i64) -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
        + chrono::Duration::seconds(seconds)
}

fn entry(model: &str) -> RequestLogEntry {
    RequestLogEntry::new("u1", ProviderName::Openai, model, at(0))
}

/// A sink that fails the models named in `failing`.
struct FlakySink {
    rows: RefCell<Vec<String>>,
    failing: Vec<&'static str>,
}

impl FlakySink {
    fn new(failing: &[&'static str]) -> Self {
        Self {
            rows: RefCell::new(Vec::new()),
            failing: failing.to_vec(),
        }
    }
}

impl RowSink for FlakySink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        // Recorded before the future is built: a `BoxFuture` must be `Send`, and a
        // `RefCell` borrow held inside it would make the sink non-`Sync` and the
        // future non-`Send`.
        let model = row.model.to_owned();
        let should_fail = self.failing.contains(&model.as_str());
        if !should_fail {
            self.rows.borrow_mut().push(model.clone());
        }
        Box::pin(async move {
            if should_fail {
                return Err(Error::Unavailable {
                    what: format!("insert failed for {model}"),
                });
            }
            Ok(model)
        })
    }
}

/// A clock that advances on every read, so a deadline can be crossed mid-flush.
struct SteppingClock {
    reads: Cell<i64>,
}

impl Clock for SteppingClock {
    fn now(&self) -> NaiveDateTime {
        let step = self.reads.get();
        self.reads.set(step + 1);
        at(step)
    }
}

/// **The invariant.** The queue is bounded and reports what it dropped, and it warns
/// once per episode rather than once per row.
#[test]
fn the_queue_is_bounded_and_a_drop_is_reported_once() {
    let mut queue = Queue::new(2);
    assert!(queue.push(entry("m1")));
    assert!(queue.push(entry("m2")));
    assert!(!queue.push(entry("m3")), "the third entry is refused, not queued");
    assert!(!queue.push(entry("m4")));
    let stats = queue.stats();
    assert_eq!(stats.pending, 2);
    assert_eq!(stats.dropped, 2);
    assert_eq!(stats.warnings, 1, "one warning per episode");
    assert_eq!(queue.pending(), 2);
    assert_eq!(DEFAULT_QUEUE_MAX, 500);
    assert_eq!(Queue::documented().stats().pending, 0);
}

/// One failing row does not wedge the drain: the failure is counted and the next row is
/// still written.
#[tokio::test]
async fn one_bad_row_does_not_wedge_the_drain() {
    let sink = FlakySink::new(&["bad"]);
    let mut queue = Queue::new(10);
    queue.push(entry("good-1"));
    queue.push(entry("bad"));
    queue.push(entry("good-2"));

    let report = queue.drain(&sink).await;
    assert_eq!(report.written, 2);
    assert_eq!(report.failed, 1);
    assert_eq!(queue.pending(), 0, "the loop did not stop at the failure");
    assert_eq!(queue.stats().written, 2);
    assert_eq!(sink.rows.borrow().len(), 2);
}

/// A pop hands out entries in order and a written entry is counted once.
#[test]
fn pop_takes_the_oldest_entry_and_mark_written_counts_it() {
    let mut queue = Queue::new(10);
    queue.push(entry("first"));
    queue.push(entry("second"));
    let first = queue.pop().expect("one waiting");
    assert_eq!(first.model, "first");
    assert_eq!(queue.pending(), 1);
    queue.mark_written();
    assert_eq!(queue.stats().written, 1);
    let second = queue.pop().expect("one waiting");
    assert_eq!(second.model, "second");
    assert!(queue.pop().is_none());
}

/// A flush stops at the deadline and says how much is left, rather than hanging a
/// container restart.
#[tokio::test]
async fn a_flush_deadline_leaves_the_rest_of_the_queue() {
    let sink = FlakySink::new(&[]);
    let mut queue = Queue::new(10);
    for index in 0..4 {
        queue.push(entry(&format!("m{index}")));
    }
    // The clock reads 0, 1, 2, …; the deadline is reached on the third read, after two
    // rows were written.
    let clock = SteppingClock {
        reads: Cell::new(0),
    };
    let outcome = queue.flush(&sink, &clock, at(2)).await;
    match outcome {
        Flush::TimedOut { remaining } => {
            assert_eq!(remaining, 2, "two rows were written, the third read saw the deadline");
        }
        other => panic!("expected a timeout, got {other:?}"),
    }

    // With a deadline that is already past, nothing is attempted at all.
    let clock = SteppingClock {
        reads: Cell::new(0),
    };
    let mut untouched = Queue::new(10);
    untouched.push(entry("m0"));
    let outcome = untouched.flush(&sink, &clock, at(-1)).await;
    assert!(matches!(outcome, Flush::TimedOut { remaining: 1 }));

    // And a generous deadline drains everything.
    let clock = SteppingClock {
        reads: Cell::new(0),
    };
    let mut drained = Queue::new(10);
    drained.push(entry("m0"));
    let outcome = drained.flush(&sink, &clock, at(60)).await;
    assert!(matches!(outcome, Flush::Drained(DrainReport { written: 1, failed: 0 })));
}
