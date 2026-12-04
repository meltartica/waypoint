//! The exactly-once `done` invariant.
//!
//! Adapters emit their own `done`. A router that also emits one closes the
//! caller's stream twice, and **the second close is silent**: the first closes the
//! response, the second is dropped on the floor. So the rule is not "emit one" but
//! "exactly one, and let the first one win".
//!
//! Two places enforce it, and both are needed because either alone is bypassed by
//! the other:
//!
//! - [`DoneGuard`] is the latch, held by each framer ([`crate::SseFramer`],
//!   [`crate::NdjsonFramer`]) so a duplicate produces no bytes at all. That is the
//!   last line of defence, and the only one that cannot be forgotten at a call
//!   site.
//! - [`swallow_duplicate_done`] is the event-layer filter, for a consumer that
//!   reads normalized events rather than bytes (the agent loop, the usage
//!   recorder), so a duplicate `done` does not reach *any* of them.
//!
//! The rule survives only if it is asserted on the wire, not on the event enum,
//! which is why the framers' tests count terminators in bytes.

use futures::{Stream, StreamExt};
use wp_types::StreamEvent;

/// A latch that lets the first `done` through and swallows every later one.
#[derive(Debug, Default)]
pub struct DoneGuard {
    closed: bool,
}

impl DoneGuard {
    /// A guard at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }

    /// Claim the right to emit the terminal frame.
    ///
    /// `true` on the first call and `false` on every later one, so a caller can
    /// decide to write nothing rather than write twice.
    pub fn claim(&mut self) -> bool {
        if self.closed {
            false
        } else {
            self.closed = true;
            true
        }
    }

    /// Whether the stream has already been closed.
    pub fn is_closed(&self) -> bool {
        self.closed
    }
}

/// Drop every `done` after the first, leaving the rest of the stream untouched.
///
/// Useful where normalized events are consumed without a framer in between. It
/// intentionally does not synthesise a `done` when the upstream ends without one:
/// the authority for that event is the router, and inventing one here would hide a
/// provider that never finished.
pub fn swallow_duplicate_done<S>(events: S) -> impl Stream<Item = StreamEvent> + Send
where
    S: Stream<Item = StreamEvent> + Send,
{
    let mut guard = DoneGuard::new();
    async_stream::stream! {
        futures::pin_mut!(events);
        while let Some(event) = events.next().await {
            if matches!(event, StreamEvent::Done { .. }) && !guard.claim() {
                tracing::debug!("duplicate `done` swallowed at the event layer");
                continue;
            }
            yield event;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::FinishReason;

    fn done() -> StreamEvent {
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "m".into(),
            id: "r1".into(),
            usage: None,
        }
    }

    fn text(delta: &str) -> StreamEvent {
        StreamEvent::Text {
            delta: delta.into(),
        }
    }

    /// Invariant: `done` is emitted exactly once, whichever layer saw it first.
    #[test]
    fn a_second_done_is_swallowed_at_the_event_layer() {
        let events = futures::stream::iter(vec![text("a"), done(), done()]);
        let kept = futures::executor::block_on(swallow_duplicate_done(events).collect::<Vec<_>>());
        assert_eq!(kept.len(), 2);
        assert_eq!(
            kept.iter()
                .filter(|e| matches!(e, StreamEvent::Done { .. }))
                .count(),
            1
        );
    }

    /// The latch is not a stream filter: every `done` claims exactly once.
    #[test]
    fn the_guard_claims_exactly_once() {
        let mut guard = DoneGuard::new();
        assert!(!guard.is_closed());
        assert!(guard.claim());
        assert!(guard.is_closed());
        assert!(!guard.claim());
    }

    /// A stream with no `done` is left alone — no invented terminal event.
    #[test]
    fn no_done_is_invented_for_a_stream_that_never_finished() {
        let events = futures::stream::iter(vec![text("a"), text("b")]);
        let kept = futures::executor::block_on(swallow_duplicate_done(events).collect::<Vec<_>>());
        assert_eq!(kept.len(), 2);
        assert!(!kept.iter().any(|e| matches!(e, StreamEvent::Done { .. })));
    }
}
