//! Scripted adapters, and the counters that make "the router did not call this" a test.
//!
//! The counters are the point: the buffered-fallback guard is `chat_calls == 0`, and "no
//! provider was contacted" is `stream_calls == 0`. An adapter that merely returned the right
//! text could not tell those apart.

use std::sync::atomic::{AtomicUsize, Ordering};

use tokio_util::sync::CancellationToken;

use wp_adapters::adapter::EventStream;
use wp_adapters::{Adapter, AdapterContext, AdapterError, BoxFuture, ProviderName};
use wp_types::{Account, ChatRequest, ChatResponse, FinishReason, StreamEvent, TokenUsage};

/// What a [`Scripted`] adapter does.
#[derive(Clone)]
pub enum Script {
    /// Stream these text deltas, then end cleanly.
    StreamOk(Vec<&'static str>),
    /// Fail before yielding anything, then answer `chat()` normally.
    StreamFailsBeforeChatOk(AdapterError, &'static str),
    /// Fail before yielding anything; `chat()` fails too.
    StreamFailsBefore(AdapterError),
    /// Yield one delta and then fail.
    StreamFailsAfterFirst(&'static str, AdapterError),
    /// Yield one delta, cancel the token and report an abort.
    StreamAbortsAfterFirst(&'static str, CancellationToken),
    /// Answer a buffered call.
    ChatOk(&'static str),
}

/// An adapter that follows a script and counts what it was asked to do.
pub struct Scripted {
    provider: ProviderName,
    script: Script,
    /// Buffered calls received.
    pub chat_calls: AtomicUsize,
    /// Stream calls received.
    pub stream_calls: AtomicUsize,
    /// Validation calls received.
    pub validate_calls: AtomicUsize,
}

impl Scripted {
    /// Build it.
    pub fn new(provider: ProviderName, script: Script) -> Self {
        Self {
            provider,
            script,
            chat_calls: AtomicUsize::new(0),
            stream_calls: AtomicUsize::new(0),
            validate_calls: AtomicUsize::new(0),
        }
    }

    /// How many buffered calls this adapter received.
    pub fn chats(&self) -> usize {
        self.chat_calls.load(Ordering::SeqCst)
    }

    /// How many stream calls this adapter received.
    pub fn streams(&self) -> usize {
        self.stream_calls.load(Ordering::SeqCst)
    }

    fn chat_response(&self, request: &ChatRequest, text: &str) -> ChatResponse {
        ChatResponse {
            id: format!("id-{}", self.provider.as_str()),
            provider: self.provider,
            model: request.model.clone(),
            content: text.to_owned(),
            finish_reason: FinishReason::Stop,
            usage: TokenUsage::new(1, 1),
            latency_ms: 0,
            tool_calls: None,
        }
    }
}

impl Adapter for Scripted {
    fn name(&self) -> ProviderName {
        self.provider
    }

    fn chat<'a>(
        &'a self,
        request: &'a ChatRequest,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<ChatResponse, AdapterError>> {
        self.chat_calls.fetch_add(1, Ordering::SeqCst);
        let script = self.script.clone();
        Box::pin(async move {
            match script {
                Script::ChatOk(text) | Script::StreamFailsBeforeChatOk(_, text) => {
                    Ok(self.chat_response(request, text))
                }
                Script::StreamFailsBefore(error) => Err(error),
                _ => Ok(self.chat_response(request, "buffered")),
            }
        })
    }

    fn stream<'a>(
        &'a self,
        _request: &'a ChatRequest,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> EventStream<'a> {
        self.stream_calls.fetch_add(1, Ordering::SeqCst);
        let script = self.script.clone();
        Box::pin(async_stream::stream! {
            match script {
                Script::StreamOk(deltas) => {
                    for delta in deltas {
                        yield Ok(StreamEvent::Text { delta: delta.to_owned() });
                    }
                }
                Script::StreamFailsBefore(error) => yield Err(error),
                Script::StreamFailsBeforeChatOk(error, _) => yield Err(error),
                Script::StreamFailsAfterFirst(delta, error) => {
                    yield Ok(StreamEvent::Text { delta: delta.to_owned() });
                    yield Err(error);
                }
                Script::StreamAbortsAfterFirst(delta, token) => {
                    yield Ok(StreamEvent::Text { delta: delta.to_owned() });
                    // Cancelled from INSIDE the stream, which is what "the client hung up
                    // mid-stream" looks like to the router.
                    token.cancel();
                    yield Err(AdapterError::Aborted);
                }
                Script::ChatOk(text) => {
                    yield Ok(StreamEvent::Text { delta: text.to_owned() });
                }
            }
        })
    }

    fn count_tokens(&self, text: &str) -> usize {
        text.len()
    }

    fn validate_config<'a>(
        &'a self,
        _account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<bool, AdapterError>> {
        self.validate_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(true) })
    }
}
