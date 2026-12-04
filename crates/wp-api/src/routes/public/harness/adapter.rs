//! The recording adapter and the one-account pool.
//!
//! Split from [`super`] at the 300-line budget. What these prove is **which call path ran**:
//! "`chat()` was called zero times on a streamed request" is a counter here rather than an
//! assertion about an HTTP body, and that counter is the only way to see a double-billed
//! generation (invariant 1).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures::future::BoxFuture;
use wp_adapters::adapter::EventStream;
use wp_adapters::router::RoutingAccount;
use wp_adapters::{Adapter, AdapterContext, AdapterError};
use wp_types::{Account, ChatRequest, ChatResponse, FinishReason, ProviderName, StreamEvent, TokenUsage};

use crate::wiring::routing::AccountPool;

/// An adapter that records which method was called and replays a canned answer or stream.
pub struct RecordingAdapter {
    /// How many buffered turns were requested. Must stay `0` on a streamed request.
    pub chat_calls: AtomicUsize,
    /// How many streams were opened.
    pub stream_calls: AtomicUsize,
    /// What a buffered turn answers.
    pub answer: Mutex<Option<ChatResponse>>,
    /// What a buffered turn fails with.
    pub chat_error: Mutex<Option<AdapterError>>,
    /// The events a stream yields, in order.
    pub events: Vec<StreamEvent>,
    /// Successive rounds, for an adapter that answers differently on its second call.
    ///
    /// A tool-using turn is at least two provider calls with different answers, which a
    /// single script cannot express: replaying the same events forever would make every
    /// round ask for the same tool and the loop would run to its cap.
    pub rounds: Mutex<Vec<Vec<StreamEvent>>>,
    /// What a stream fails with instead.
    pub stream_error: Mutex<Option<AdapterError>>,
    /// Every `ChatRequest` that reached the adapter, in order.
    ///
    /// The only way to see what the *prompt* was: an assertion on the response body can prove a
    /// turn happened, but not that the person-shaped block it was built from travelled with it.
    pub seen: Mutex<Vec<ChatRequest>>,
}

impl RecordingAdapter {
    /// An adapter answering `content` with one text token.
    pub fn answering(content: &str) -> Arc<Self> {
        Arc::new(Self {
            chat_calls: AtomicUsize::new(0),
            stream_calls: AtomicUsize::new(0),
            answer: Mutex::new(Some(answer(content))),
            chat_error: Mutex::new(None),
            events: vec![
                StreamEvent::Text { delta: content.to_owned() },
                StreamEvent::Usage { usage: TokenUsage::new(7, 3) },
                StreamEvent::Done {
                    finish_reason: FinishReason::Stop,
                    model: "gpt-4o".to_owned(),
                    id: "resp-1".to_owned(),
                    usage: Some(TokenUsage::new(7, 3)),
                },
            ],
            rounds: Mutex::new(Vec::new()),
            stream_error: Mutex::new(None),
            seen: Mutex::new(Vec::new()),
        })
    }

    /// An adapter whose buffered turn fails with `error`.
    pub fn failing(error: AdapterError) -> Arc<Self> {
        let adapter = Self::answering("");
        *adapter.chat_error.lock().expect("lock") = Some(error);
        adapter
    }

    /// An adapter whose stream yields exactly `events`.
    pub fn streaming(events: Vec<StreamEvent>) -> Arc<Self> {
        Self::scripted(vec![events])
    }

    /// An adapter that answers each stream call with the next round it was given.
    ///
    /// Once the rounds run out the last one repeats, so a loop that never stops asking
    /// still terminates on its own cap instead of panicking inside a test.
    pub fn scripted(rounds: Vec<Vec<StreamEvent>>) -> Arc<Self> {
        Arc::new(Self {
            chat_calls: AtomicUsize::new(0),
            stream_calls: AtomicUsize::new(0),
            answer: Mutex::new(Some(answer("streamed"))),
            chat_error: Mutex::new(None),
            events: Vec::new(),
            rounds: Mutex::new(rounds),
            stream_error: Mutex::new(None),
            seen: Mutex::new(Vec::new()),
        })
    }

    /// How many buffered turns were requested.
    pub fn buffered_calls(&self) -> usize {
        self.chat_calls.load(Ordering::SeqCst)
    }

    /// How many streams were opened.
    pub fn streams(&self) -> usize {
        self.stream_calls.load(Ordering::SeqCst)
    }

    /// Every request the adapter was handed, in order.
    pub fn requests(&self) -> Vec<ChatRequest> {
        self.seen.lock().expect("lock").clone()
    }

    /// Note what was asked for.
    fn record(&self, request: &ChatRequest) {
        self.seen.lock().expect("lock").push(request.clone());
    }
}

/// One canned buffered answer.
fn answer(content: &str) -> ChatResponse {
    ChatResponse {
        id: "resp-1".to_owned(),
        provider: ProviderName::Openai,
        model: "gpt-4o".to_owned(),
        content: content.to_owned(),
        finish_reason: FinishReason::Stop,
        usage: TokenUsage::new(7, 3),
        latency_ms: 12,
        tool_calls: None,
    }
}

impl Adapter for RecordingAdapter {
    fn name(&self) -> ProviderName {
        ProviderName::Openai
    }

    fn chat<'a>(
        &'a self,
        request: &'a ChatRequest,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<ChatResponse, AdapterError>> {
        self.chat_calls.fetch_add(1, Ordering::SeqCst);
        self.record(request);
        Box::pin(async move {
            if let Some(error) = self.chat_error.lock().expect("lock").clone() {
                return Err(error);
            }
            self.answer
                .lock()
                .expect("lock")
                .clone()
                .ok_or_else(|| AdapterError::decode(ProviderName::Openai, "no canned answer"))
        })
    }

    fn stream<'a>(
        &'a self,
        request: &'a ChatRequest,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> EventStream<'a> {
        self.stream_calls.fetch_add(1, Ordering::SeqCst);
        self.record(request);
        let mut queued = self.rounds.lock().expect("lock");
        let events = if queued.is_empty() {
            self.events.clone()
        } else if queued.len() == 1 {
            queued[0].clone()
        } else {
            queued.remove(0)
        };
        drop(queued);
        let error = self.stream_error.lock().expect("lock").clone();
        Box::pin(futures::stream::iter(match error {
            Some(error) => vec![Err(error)],
            None => events.into_iter().map(Ok).collect(),
        }))
    }

    fn count_tokens(&self, text: &str) -> usize {
        text.len() / 4
    }

    fn validate_config<'a>(
        &'a self,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<bool, AdapterError>> {
        Box::pin(async { Ok(true) })
    }
}

/// An account pool holding exactly what a test hands it.
pub struct Pool(pub Vec<RoutingAccount>);

impl AccountPool for Pool {
    fn accounts<'a>(&'a self, _tenant: Option<&'a str>) -> BoxFuture<'a, Vec<RoutingAccount>> {
        Box::pin(async move { self.0.clone() })
    }
}

/// One account claiming `model`, with a credential a test can look for.
pub fn account(model: &str) -> RoutingAccount {
    RoutingAccount::new(
        Account {
            id: "account-1".to_owned(),
            created_by_user_id: None,
            provider: ProviderName::Openai,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            api_key: Some("SK-HARNESS-CREDENTIAL".to_owned()),
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            session_cookie: None,
            session_token: None,
            session_expires_at: None,
            org_id: None,
            nickname: None,
            endpoint: None,
            custom_headers: None,
        },
        vec![model.to_owned()],
    )
}
