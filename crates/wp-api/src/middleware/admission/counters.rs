//! The counters admission keeps, and the row `/healthz` reports.
//!
//! Split from `admission.rs` at the 300-line budget: that file is the **decision** (size,
//! then capacity, then the body wrap), this one is the **accounting** a reader looks at.
//!
//! `released` is the counter a leak shows up in. A slot leaked on the success path is
//! worse than a missed rejection — it shrinks the effective cap by one, permanently,
//! until the process restarts — so the number the wrapper increments is exported rather
//! than kept private to the closure that uses it.

use std::sync::atomic::{AtomicI64, AtomicU64};
use std::sync::Arc;

/// The counters `/healthz` reports.
#[derive(Debug, Default)]
pub struct Counters {
    /// Generations in flight right now.
    pub in_flight: AtomicI64,
    /// Requests refused by the concurrency cap.
    pub rejected: AtomicU64,
    /// Requests refused by the size cap.
    pub too_large: AtomicU64,
    /// Slots released, shared with the per-key counters. It must equal the number of
    /// slots taken; a leak shows up here and nowhere else.
    pub released: Arc<AtomicU64>,
}

/// One row of the admission picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdmissionSnapshot {
    /// Generations in flight.
    pub in_flight: i64,
    /// The effective cap.
    pub max_in_flight: u32,
    /// Requests refused by the cap.
    pub rejected: u64,
    /// Requests refused by the size cap.
    pub too_large: u64,
    /// Slots released.
    pub released: u64,
    /// Gateway keys currently holding a per-key slot.
    pub keys_holding_a_slot: usize,
}
