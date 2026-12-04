//! The client-hang-up guard: a port of `guardedController`.
//!
//! Two failures are what this exists to prevent, and both only appear once
//! cancellation is actually wired up:
//!
//! - A cancelled response stream rejects the next write. The rejection landed in
//!   the route's own `catch`, whose first action was **another write** — so a
//!   client hanging up surfaced as an exception escaping the handler instead of
//!   as a clean end of stream.
//! - The terminal frame is written after the provider stream returns. For an
//!   aborted request nobody is left to receive it, and writing it is exactly what
//!   triggered the rejection above.
//!
//! Deliberately not a queue and not a buffer: it adds no latency and holds no
//! backpressure state, because frames are written straight through exactly as
//! before.
//!
//! The two layers are both required, the same way `streamOnce` and the router are
//! both required on the TypeScript side: the flag check stops the common case
//! before any work, and the swallowed sink error covers a stream cancelled
//! *between* the check and the write.

use bytes::Bytes;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::StreamError;

/// A cheap, cloneable "the client is gone" flag.
///
/// Cheap enough to check before every frame: one relaxed-enough atomic load and
/// no allocation. The writer holds one; the route holds the other so a disconnect
/// can be signalled from the transport task.
#[derive(Debug, Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    /// A fresh, live flag.
    pub fn new() -> Self {
        Self::default()
    }

    /// Mark the stream cancelled. Idempotent: the second hang-up is not news.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// Whether the stream is already cancelled.
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// What a [`FrameSink`] reported when a write failed.
#[derive(Debug)]
pub enum SinkError {
    /// The stream was cancelled (the client hung up). Never an error to the
    /// caller: an aborted request has no audience to report to.
    Cancelled,
    /// Anything else — an encoding failure, a closed channel, a socket error.
    Other(String),
}

/// Where framed bytes go.
///
/// Implemented by the transport (an axum body channel, a socket, a file) and by
/// the recording sink the tests use. The writer never sees the transport, which
/// is what lets the cancellation rules be tested without a socket.
pub trait FrameSink: Send {
    /// Write one frame.
    fn write(&mut self, frame: Bytes) -> Result<(), SinkError>;

    /// Close the sink. Called at most once by [`GuardedWriter::close`], and a
    /// no-op when the stream was cancelled.
    fn close(&mut self) -> Result<(), SinkError>;
}

/// What one [`GuardedWriter::enqueue`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteOutcome {
    /// The frame reached the sink.
    Written,
    /// The stream was cancelled: no frame was built, or the sink refused it.
    Cancelled,
}

/// A writer that checks cancellation before doing any work.
pub struct GuardedWriter<S> {
    sink: S,
    cancellation: Cancellation,
    written: usize,
}

impl<S: FrameSink> GuardedWriter<S> {
    /// Wrap a sink with a cancellation flag.
    pub fn new(sink: S, cancellation: Cancellation) -> Self {
        Self {
            sink,
            cancellation,
            written: 0,
        }
    }

    /// Build and write one frame, unless the stream is already gone.
    ///
    /// The build is a callback, not a finished [`Bytes`]: cancellation is checked
    /// **before** the frame is built, so an aborted stream does no work at all
    /// rather than building a frame and discarding it. That is the whole point of
    /// the port — the TypeScript version built the chunk first because it had to
    /// evaluate its argument, and this one structurally cannot.
    pub fn enqueue<F>(&mut self, build: F) -> Result<WriteOutcome, StreamError>
    where
        F: FnOnce() -> Result<Bytes, StreamError>,
    {
        if self.cancellation.is_cancelled() {
            return Ok(WriteOutcome::Cancelled);
        }
        let frame = build()?;
        match self.sink.write(frame) {
            Ok(()) => {
                self.written += 1;
                Ok(WriteOutcome::Written)
            }
            Err(SinkError::Cancelled) => {
                tracing::debug!("frame dropped: the response stream was cancelled");
                Ok(WriteOutcome::Cancelled)
            }
            Err(SinkError::Other(message)) => {
                // Cancelled between the check and the write: the sink's error *is*
                // the cancellation, so it is swallowed rather than escaping into a
                // route-level `catch` that would try to write to the same dead
                // stream. A genuine fault still propagates.
                if self.cancellation.is_cancelled() {
                    tracing::debug!(%message, "frame dropped: cancelled mid-write");
                    Ok(WriteOutcome::Cancelled)
                } else {
                    Err(StreamError::Sink(message))
                }
            }
        }
    }

    /// Close the stream, unless a client hanging up already did.
    pub fn close(&mut self) -> Result<WriteOutcome, StreamError> {
        if self.cancellation.is_cancelled() {
            return Ok(WriteOutcome::Cancelled);
        }
        match self.sink.close() {
            Ok(()) => Ok(WriteOutcome::Written),
            Err(SinkError::Cancelled) => Ok(WriteOutcome::Cancelled),
            Err(SinkError::Other(message)) if self.cancellation.is_cancelled() => {
                tracing::debug!(%message, "close swallowed: cancelled mid-close");
                Ok(WriteOutcome::Cancelled)
            }
            Err(SinkError::Other(message)) => Err(StreamError::Sink(message)),
        }
    }

    /// How many frames actually reached the sink.
    pub fn written(&self) -> usize {
        self.written
    }

    /// The sink, for tests and for transports that hand their buffer back.
    pub fn sink(&self) -> &S {
        &self.sink
    }
}

/// Drive framed bytes into a guarded writer, stopping at the first cancellation.
///
/// This is the one place the gateway writes to a stream whose client may have
/// hung up: framing stays in [`crate::sse`] / [`crate::ndjson`], the guard stays
/// in [`GuardedWriter`], and this ties them together so no route has to.
pub async fn pump<S>(
    frames: S,
    writer: &mut GuardedWriter<impl FrameSink>,
) -> Result<usize, StreamError>
where
    S: futures::Stream<Item = Result<Bytes, StreamError>>,
{
    use futures::StreamExt;
    futures::pin_mut!(frames);
    let mut written = 0usize;
    while let Some(frame) = frames.next().await {
        let frame = frame?;
        match writer.enqueue(|| Ok(frame))? {
            WriteOutcome::Written => written += 1,
            WriteOutcome::Cancelled => return Ok(written),
        }
    }
    writer.close()?;
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_sink::{Behaviour, RecordingSink};

    fn frame() -> Result<Bytes, StreamError> {
        Ok(Bytes::from_static(b"data: {}\n\n"))
    }

    /// Invariant: a cancelled stream does no work — nothing built, nothing
    /// written, nothing escaped.
    #[test]
    fn a_cancelled_stream_builds_and_writes_nothing() {
        let cancellation = Cancellation::new();
        cancellation.cancel();
        let mut writer = GuardedWriter::new(RecordingSink::accepting(), cancellation.clone());
        let mut built = 0usize;
        let outcome = writer
            .enqueue(|| {
                built += 1;
                frame()
            })
            .expect("a cancellation is not an error");
        assert_eq!(outcome, WriteOutcome::Cancelled);
        assert_eq!(built, 0, "the frame must not be built at all");
        assert_eq!(writer.written(), 0);
        assert!(writer.sink().frames.is_empty());
    }

    /// Invariant: an error from a stream cancelled between the check and the write
    /// is swallowed, never surfaced as a route-level failure.
    #[test]
    fn a_write_that_fails_because_the_stream_was_cancelled_is_swallowed() {
        let cancellation = Cancellation::new();
        let sink = RecordingSink::with(Behaviour::CancelThenFault, cancellation.clone());
        let mut writer = GuardedWriter::new(sink, cancellation);
        let outcome = writer.enqueue(frame).expect("must not error");
        assert_eq!(outcome, WriteOutcome::Cancelled);
        assert_eq!(writer.written(), 0);
    }

    /// A sink that reports cancellation directly is also not an error.
    #[test]
    fn a_sink_reported_cancellation_is_not_an_error() {
        let cancellation = Cancellation::new();
        let sink = RecordingSink::with(Behaviour::ReportCancelled, cancellation.clone());
        let mut writer = GuardedWriter::new(sink, cancellation);
        assert_eq!(writer.enqueue(frame).unwrap(), WriteOutcome::Cancelled);
        assert_eq!(writer.written(), 0);
    }

    /// The guard must not be a blanket swallow: a real sink fault still surfaces,
    /// or a broken transport would look like a client hanging up forever.
    #[test]
    fn a_real_sink_fault_still_propagates() {
        let cancellation = Cancellation::new();
        let sink = RecordingSink::with(Behaviour::Fault, cancellation.clone());
        let mut writer = GuardedWriter::new(sink, cancellation);
        assert!(matches!(writer.enqueue(frame), Err(StreamError::Sink(_))));
    }

    /// Closing a cancelled stream does not touch the sink, and closing twice is
    /// not an error (the second close is silent in the wire format too).
    #[test]
    fn close_is_a_no_op_when_cancelled_and_idempotent_otherwise() {
        let cancellation = Cancellation::new();
        cancellation.cancel();
        let mut writer = GuardedWriter::new(RecordingSink::accepting(), cancellation);
        assert_eq!(writer.close().unwrap(), WriteOutcome::Cancelled);
        assert_eq!(writer.sink().closes, 0);

        let mut live = GuardedWriter::new(RecordingSink::accepting(), Cancellation::new());
        assert_eq!(live.close().unwrap(), WriteOutcome::Written);
        assert_eq!(live.close().unwrap(), WriteOutcome::Written);
        assert_eq!(live.sink().closes, 2);
    }
}
