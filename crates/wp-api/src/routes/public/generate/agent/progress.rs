//! What the loop accumulates across rounds.
//!
//! Three facts live longer than one round and each has a rule the loop must not re-derive:
//! the usage total (N rounds are N billed generations), the time to first token (measured
//! from before the first round, stamped by the first **non-empty text** delta anywhere in
//! the turn), and the model that actually served it. Keeping them in one type means the
//! finish path is written once, and a round cannot report "nothing produced" for a turn that
//! already streamed text.

use std::time::Instant;

use wp_db::models::request::StreamOutcome;
use wp_features::agent::add_usage;
use wp_types::{StreamEvent, TokenUsage};

/// Everything one turn accumulates while its rounds run.
pub(super) struct Progress {
    /// Every round's usage summed, because every round was billed.
    total: TokenUsage,
    /// Milliseconds to the first visible token, or `None` if none was ever visible.
    ttft: Option<u32>,
    /// The model the caller asked for until a provider names the one that served.
    served: String,
    /// Whether anything a client can see was produced.
    produced: bool,
    /// When the turn started, so TTFT is measured across rounds and not from the last one.
    started: Instant,
}

impl Progress {
    /// Start a turn for `model`, with the clock running.
    pub(super) fn new(model: &str) -> Self {
        Self {
            total: TokenUsage::default(),
            ttft: None,
            served: model.to_owned(),
            produced: false,
            started: Instant::now(),
        }
    }

    /// Note what an event means for the turn as a whole.
    ///
    /// TTFT is stamped by the first **non-empty text** delta: a round that only called a
    /// tool proved no token was visible to anybody, so stamping there would report a fast
    /// first token for a turn whose user saw nothing.
    pub(super) fn observe(&mut self, event: &StreamEvent) {
        match event {
            StreamEvent::Text { delta } if !delta.is_empty() => {
                self.produced = true;
                if self.ttft.is_none() {
                    self.ttft = Some(self.started.elapsed().as_millis() as u32);
                }
            }
            // Reasoning is visible to the user and a tool result is rendered by the surface,
            // so both mean the turn produced something.
            StreamEvent::Reasoning { .. } | StreamEvent::ToolResult { .. } => self.produced = true,
            StreamEvent::Done { model, .. } if !model.is_empty() => self.served.clone_from(model),
            _ => {}
        }
    }

    /// Count a result the loop executed rather than the provider emitted.
    pub(super) fn mark_produced(&mut self) {
        self.produced = true;
    }

    /// Add a round's usage to the total.
    pub(super) fn absorb(&mut self, usage: TokenUsage) {
        self.total = add_usage(self.total, usage);
    }

    /// The model to record on the usage row.
    pub(super) fn served(&self) -> &str {
        &self.served
    }

    /// What the row says happened, from whether any token reached the client.
    pub(super) fn outcome(&self) -> StreamOutcome {
        if self.produced {
            StreamOutcome::Streamed
        } else {
            StreamOutcome::StreamedNoText
        }
    }

    /// The accumulated usage total.
    pub(super) fn total(&self) -> TokenUsage {
        self.total
    }

    /// The stamped time to first token.
    pub(super) fn ttft(&self) -> Option<u32> {
        self.ttft
    }
}
