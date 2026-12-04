//! Test doubles for the frame sink.
//!
//! Only compiled under `cfg(test)`. It lives in its own file because two modules'
//! tests need it (`event.rs` for the writer's cancellation rules, `lib.rs` for the
//! pump), and a shared sink inside one of them would make the other depend on a
//! sibling's `#[cfg(test)]` internals.

use bytes::Bytes;

use crate::event::{Cancellation, FrameSink, SinkError};

/// How a [`RecordingSink`] reacts to the next write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Behaviour {
    /// Accept every frame.
    Accept,
    /// Report `SinkError::Cancelled` on the first write.
    ReportCancelled,
    /// Cancel the flag, then report a generic error: exactly what a stream
    /// cancelled between the writer's check and the write does.
    CancelThenFault,
    /// Report a generic error without cancelling: a real transport fault.
    Fault,
}

/// A sink that records what it was given and can fail on purpose.
#[derive(Debug)]
pub(crate) struct RecordingSink {
    /// Every frame the sink accepted.
    pub(crate) frames: Vec<Bytes>,
    /// How many times it was closed.
    pub(crate) closes: usize,
    behaviour: Behaviour,
    cancellation: Option<Cancellation>,
}

impl RecordingSink {
    /// A sink that accepts everything.
    pub(crate) fn accepting() -> Self {
        Self::with(Behaviour::Accept, Cancellation::new())
    }

    /// A sink with a chosen failure mode, holding a handle on the flag it may
    /// cancel.
    pub(crate) fn with(behaviour: Behaviour, cancellation: Cancellation) -> Self {
        Self {
            frames: Vec::new(),
            closes: 0,
            behaviour,
            cancellation: Some(cancellation),
        }
    }
}

impl FrameSink for RecordingSink {
    fn write(&mut self, frame: Bytes) -> Result<(), SinkError> {
        match self.behaviour {
            Behaviour::Accept => {
                self.frames.push(frame);
                Ok(())
            }
            Behaviour::ReportCancelled => Err(SinkError::Cancelled),
            Behaviour::CancelThenFault => {
                if let Some(cancellation) = &self.cancellation {
                    cancellation.cancel();
                }
                Err(SinkError::Other("the response stream was cancelled".into()))
            }
            Behaviour::Fault => Err(SinkError::Other("the sink is broken".into())),
        }
    }

    fn close(&mut self) -> Result<(), SinkError> {
        self.closes += 1;
        Ok(())
    }
}
