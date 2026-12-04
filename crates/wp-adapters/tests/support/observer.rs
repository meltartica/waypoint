//! Recording what the router did, and draining a stream into assertions.
//!
//! "Was this account quarantined" is an assertion, not an inspection: the router reports
//! failures through [`RouteObserver`], so an observer that records them makes a missing
//! report a test failure. That is how invariant 3 proves a cancellation never quarantines.

use std::sync::Mutex;

use futures::StreamExt;
use wp_adapters::{AdapterError, RouteError, RouteObserver, RouteStream};
use wp_types::{Account, StreamEvent};

/// Records every attempt and failure.
#[derive(Default)]
pub struct RecordingObserver {
    /// Account ids attempted, in order.
    pub attempts: Mutex<Vec<String>>,
    /// Account ids the router reported as failed.
    pub failures: Mutex<Vec<String>>,
}

impl RecordingObserver {
    /// A fresh observer.
    pub fn new() -> Self {
        Self::default()
    }

    /// Attempted account ids.
    pub fn attempts(&self) -> Vec<String> {
        self.attempts.lock().unwrap().clone()
    }

    /// Failed account ids.
    pub fn failures(&self) -> Vec<String> {
        self.failures.lock().unwrap().clone()
    }
}

impl RouteObserver for RecordingObserver {
    fn on_attempt(&self, account: &Account) {
        self.attempts.lock().unwrap().push(account.id.clone());
    }

    fn on_failure(&self, account: &Account, _error: &AdapterError) {
        self.failures.lock().unwrap().push(account.id.clone());
    }
}

/// Drain a router stream, keeping the successes and the terminal error.
pub async fn drain(mut stream: RouteStream<'_>) -> (Vec<StreamEvent>, Option<RouteError>) {
    let mut events = Vec::new();
    let mut error = None;
    while let Some(item) = stream.next().await {
        match item {
            Ok(event) => events.push(event),
            Err(failure) => {
                error = Some(failure);
                break;
            }
        }
    }
    (events, error)
}
