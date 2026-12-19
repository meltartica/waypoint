//! The caller-facing person seam, stubbed.
//!
//! Split from `harness.rs` at the 300-line budget, along the seam it stands in for: this is
//! everything a test needs to say "this person has these rows", and nothing about requests,
//! rows or state.
//!
//! ## What the spies are for
//!
//! `asked` is the second half of the proof. A route that resolves the context for the wrong
//! caller, or resolves it twice, produces the same response body — only the recorded ids show
//! it. The person-shaped block itself is asserted on the **provider request**, through
//! `RecordingAdapter::requests`.

use std::sync::{Arc, Mutex};

use futures::future::BoxFuture;
use wp_features::person::{
    PersonContext, PersonalizationBlock, PersonalizationState, QuickAnswer,
};

use super::super::seams::People;

/// A caller-facing person context: no personalization at all.
pub struct StubPerson {
    /// What this person's context answers.
    pub context: PersonContext,
    /// The users the context was asked about, so a test can prove the id travelled.
    pub asked: Mutex<Vec<String>>,
    /// The `personalize` value of each ask, in order.
    pub asked_personalize: Mutex<Vec<Option<bool>>>,
}

impl StubPerson {
    /// An empty person.
    pub fn empty() -> Arc<Self> {
        Self::holding(PersonContext::default())
    }

    /// A person with one standing fact in memory.
    ///
    /// Used to prove the block reaches the **provider request** rather than merely being
    /// assembled: a memory is context, not a reply, so nothing about the response body shows it.
    pub fn with_memory(fact: &str) -> Arc<Self> {
        Self::holding(PersonContext {
            personalization: enabled(),
            memories: vec![fact.to_owned()],
            ..PersonContext::default()
        })
    }

    /// A person with one `direct` quick answer triggered by "hello".
    pub fn with_direct(id: &str, body: &str) -> Arc<Self> {
        Self::holding(PersonContext {
            personalization: enabled(),
            quick_answers: vec![QuickAnswer {
                id: id.to_owned(),
                title: "greeting".to_owned(),
                body: body.to_owned(),
                triggers: vec!["hello".to_owned()],
                direct: true,
                command: None,
            }],
            ..PersonContext::default()
        })
    }

    /// A person holding `context`.
    pub fn holding(context: PersonContext) -> Arc<Self> {
        Arc::new(Self {
            context,
            asked: Mutex::new(Vec::new()),
            asked_personalize: Mutex::new(Vec::new()),
        })
    }
}

/// A profile row that asks to be sent, with nothing in it.
///
/// Without it `PersonalizationState::default()` is `Absent`, and the assembler treats absent as
/// **on** — which is right, but it makes a test that means "personalization is on" say nothing.
fn enabled() -> PersonalizationState {
    PersonalizationState::Present(PersonalizationBlock {
        enabled: true,
        ..PersonalizationBlock::default()
    })
}

impl People for StubPerson {
    fn context(
        &self,
        user_id: String,
        personalize: Option<bool>,
    ) -> BoxFuture<'_, PersonContext> {
        let context = self.context.clone();
        Box::pin(async move {
            self.asked
                .lock()
                .expect("a poisoned spy still records")
                .push(user_id);
            self.asked_personalize
                .lock()
                .expect("a poisoned spy still records")
                .push(personalize);
            context
        })
    }
}
