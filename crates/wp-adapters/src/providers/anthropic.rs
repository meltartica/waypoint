//! Anthropic's Messages API: a different shape, not a flag.
//!
//! Ported from `providers/anthropic/adapter.ts`; the wire mapping lives in
//! [`crate::providers::anthropic_compat`] because five structural differences from
//! OpenAI's format are worth a file of their own. The adapter here owns the two calls and
//! the stream's three event kinds:
//!
//! - `content_block_start` with a `tool_use` block → a `tool_call` carrying the name and
//!   id (the arguments arrive separately);
//! - `content_block_delta`: `text_delta` is the answer, `thinking_delta` is **reasoning**
//!   (kept off the text channel, or the scratchpad reaches the reply), `input_json_delta`
//!   is a partial arguments fragment;
//! - `message_delta`: usage, and the stop reason when it finally arrives.
//!
//! The wire's block index and the tool index the caller sees are not the same number — a
//! text block shifts the offsets — so the mapping is kept explicitly.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::{content_to_text, Account, ChatRequest, ChatResponse, MessageRole, ProviderName};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::headers;
use crate::http::{json as http_json, sse, BoxFuture, Clock, HttpRequest, Transport};
use crate::providers::anthropic_compat as mapping;
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderEndpoint, ProviderSpec,
};
use crate::token::TokenCounter;

/// The default endpoint, when the account stores none.
pub const DEFAULT_ENDPOINT: &str = "https://api.anthropic.com/v1";

/// `max_tokens` is required by this API; 4096 is what the TS adapter defaulted to.
pub const DEFAULT_MAX_TOKENS: u32 = 4096;

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::Anthropic,
        label: "Anthropic".to_owned(),
        models_dev_id: Some("anthropic".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some(DEFAULT_ENDPOINT.to_owned()),
        endpoints: vec![ProviderEndpoint::new("Anthropic", DEFAULT_ENDPOINT)],
        models_url: Some("https://api.anthropic.com/v1/models".to_owned()),
        // The key travels in `x-api-key`, not `Authorization`, and the API pins a version;
        // both are declared so discovery stays data.
        discovery: DiscoveryKind::XApiKey {
            path: "/v1/models".to_owned(),
            version: Some(headers::ANTHROPIC_VERSION.to_owned()),
        },
        quota: None,
        capabilities: ProviderCapabilities::new(true, true, false),
    }
}

/// The adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(Anthropic {
        http: env.http.clone(),
        clock: env.clock.clone(),
        counter: TokenCounter::new(),
    })
}

struct Anthropic {
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    counter: TokenCounter,
}

impl Anthropic {
    fn url(&self, account: &Account) -> String {
        let base = match account.endpoint.as_deref() {
            Some(endpoint) if !crate::spec::is_sentinel(endpoint) && !endpoint.is_empty() => endpoint,
            // The TS adapter never passed a baseURL, so an override was silently ignored.
            // Honoured here on purpose: an editable field that nothing reads is the bug
            // AGENTS.md keeps naming.
            _ => DEFAULT_ENDPOINT,
        };
        crate::http::join_url(base, "/messages")
    }

    fn headers(&self, account: &Account) -> Vec<(String, String)> {
        headers::merge(
            headers::credential_headers(ProviderName::Anthropic, account),
            account.custom_headers.as_ref(),
        )
    }

    fn body(&self, request: &ChatRequest, stream: bool) -> Value {
        let system = request
            .messages
            .iter()
            .find(|message| message.role == MessageRole::System)
            .map(|message| content_to_text(&message.content));
        let mut body = json!({
            "model": request.model,
            "max_tokens": request.max_tokens.unwrap_or(DEFAULT_MAX_TOKENS),
            // The system turn is a separate field here, not a message.
            "messages": request
                .messages
                .iter()
                .filter(|message| message.role != MessageRole::System)
                .map(mapping::message_to_wire)
                .collect::<Vec<_>>(),
            "stream": stream,
        });
        if let Some(system) = system.filter(|system| !system.is_empty()) {
            body["system"] = json!(system);
        }
        if let Some(temperature) = request.temperature {
            body["temperature"] = json!(temperature);
        }
        if let Some(tools) = request.tools.as_deref().filter(|tools| !tools.is_empty()) {
            body["tools"] = json!(mapping::tools_wire(tools));
        }
        if let Some(choice) = request.tool_choice.as_ref() {
            body["tool_choice"] = mapping::tool_choice_wire(choice);
        }
        body
    }
}

impl Adapter for Anthropic {
    fn name(&self) -> ProviderName {
        ProviderName::Anthropic
    }

    fn chat<'a>(
        &'a self,
        request: &'a ChatRequest,
        account: &'a Account,
        context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<ChatResponse, AdapterError>> {
        Box::pin(async move {
            context.check()?;
            let started_ms = self.clock.now_ms();
            let http_request = HttpRequest::json(self.url(account), &self.body(request, false))
                .headers(self.headers(account))
                .with_cancel(context.cancel_token());
            let value =
                http_json::send_json(&*self.http, ProviderName::Anthropic, http_request).await?;
            let blocks = value.get("content").cloned().unwrap_or_else(|| json!([]));
            let tool_calls = mapping::tool_calls_of(&blocks);
            let mut reason = mapping::finish_reason(value.get("stop_reason").and_then(Value::as_str));
            if tool_calls.is_some() {
                // A call was made, whatever the provider said; the loop branches on this.
                reason = wp_types::FinishReason::ToolCalls;
            }
            Ok(ChatResponse {
                id: value
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                provider: ProviderName::Anthropic,
                model: value
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or(request.model.as_str())
                    .to_owned(),
                content: mapping::content_of(&blocks),
                finish_reason: reason,
                usage: mapping::usage_of(value.get("usage").unwrap_or(&Value::Null)),
                latency_ms: self.clock.now_ms().saturating_sub(started_ms),
                tool_calls,
            })
        })
    }

    fn stream<'a>(
        &'a self,
        request: &'a ChatRequest,
        account: &'a Account,
        context: &'a AdapterContext,
    ) -> EventStream<'a> {
        Box::pin(async_stream::stream! {
            if let Err(error) = context.check() {
                yield Err(error);
                return;
            }
            let http_request = HttpRequest::json(self.url(account), &self.body(request, true))
                .headers(self.headers(account))
                .with_cancel(context.cancel_token())
                .header("Accept", "text/event-stream");
            let response = match http_json::send(&*self.http, ProviderName::Anthropic, http_request).await {
                Ok(response) => response,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let frames = sse::sse_events(response.into_byte_stream(), ProviderName::Anthropic);
            futures::pin_mut!(frames);
            // The wire's block index and the caller's tool index differ; the mapping lives
            // in `mapping::StreamState`.
            let mut state = mapping::StreamState::new();
            while let Some(frame) = futures::StreamExt::next(&mut frames).await {
                if context.is_cancelled() {
                    yield Err(AdapterError::Aborted);
                    return;
                }
                let frame = match frame {
                    Ok(frame) => frame,
                    Err(error) => {
                        yield Err(error);
                        return;
                    }
                };
                let Ok(payload) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                for event in state.absorb(&payload) {
                    yield Ok(event);
                }
            }
        })
    }
    fn count_tokens(&self, text: &str) -> usize {
        self.counter.count_tokens(text)
    }

    fn validate_config<'a>(
        &'a self,
        account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<bool, AdapterError>> {
        Box::pin(async move { Ok(account.api_key.as_deref().is_some_and(|key| !key.is_empty())) })
    }
}

