//! DeepSeek's **web** API: undocumented, session-cookie authenticated, text only.
//!
//! Ported from `providers/deepseek-web/adapter.ts`. Three deliberate decisions:
//!
//! - **`modelsDevId: None`.** The web surface publishes no pricing, so its requests
//!   record as `unpriced` rather than being estimated. A model with no price is
//!   deliberately unroutable through the catalogue, which is correct here because
//!   this provider is chosen by an *account*, never by model id.
//! - **`account.endpoint` wins.** In TS the base URL was hardcoded, so a
//!   `ProviderConfig` override for this provider was silently ignored — the same
//!   "documented, editable, read by nothing" shape as the decorative switches.
//! - **The stream parser accepts more than SSE.** This is somebody's web app, not a
//!   published streaming contract: it may send `data:` lines, bare JSON lines, or one
//!   whole JSON object that ignores `stream: true`. Assuming SSE would deliver
//!   *nothing* on the third, which looks like a broken model rather than a broken
//!   parser.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::{content_to_text, Account, ChatRequest, ChatResponse, ProviderName, StreamEvent};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::headers;
use crate::http::{json as http_json, sse, join_url, BoxFuture, Clock, HttpRequest, Transport};
use crate::providers::compat;
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderSpec,
};
use crate::token::TokenCounter;

/// The web API's base, when the account stores none.
pub const DEFAULT_ENDPOINT: &str = "https://chat.deepseek.com/api/v0";

/// The browser user agent the web surface expects.
pub const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::DeepseekWeb,
        label: "DeepSeek (Web)".to_owned(),
        models_dev_id: None,
        credential: CredentialKind::ApiKey,
        default_endpoint: Some(DEFAULT_ENDPOINT.to_owned()),
        endpoints: Vec::new(),
        models_url: None,
        discovery: DiscoveryKind::Custom,
        quota: None,
        capabilities: ProviderCapabilities::new(false, false, false),
    }
}

/// The adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(DeepSeekWeb {
        http: env.http.clone(),
        clock: env.clock.clone(),
        counter: TokenCounter::new(),
    })
}

struct DeepSeekWeb {
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    counter: TokenCounter,
}

impl DeepSeekWeb {
    fn base(&self, account: &Account) -> String {
        match account.endpoint.as_deref() {
            Some(endpoint) if !crate::spec::is_sentinel(endpoint) && !endpoint.is_empty() => {
                endpoint.to_owned()
            }
            _ => DEFAULT_ENDPOINT.to_owned(),
        }
    }

    fn url(&self, account: &Account) -> String {
        join_url(&self.base(account), "/chat/completions")
    }

    fn headers(&self, account: &Account) -> Vec<(String, String)> {
        let mut own = headers::credential_headers(ProviderName::DeepseekWeb, account);
        own.push(("User-Agent".to_owned(), USER_AGENT.to_owned()));
        headers::merge(own, account.custom_headers.as_ref())
    }

    fn body(&self, request: &ChatRequest, stream: bool) -> Value {
        let mut body = json!({
            "model": request.model,
            // Text only: this surface has no content-part protocol at all.
            "messages": request
                .messages
                .iter()
                .map(|message| json!({
                    "role": role_name(message.role),
                    "content": content_to_text(&message.content),
                }))
                .collect::<Vec<_>>(),
            "stream": stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        if let Some(temperature) = request.temperature {
            body["temperature"] = json!(temperature);
        }
        body
    }
}

const fn role_name(role: wp_types::MessageRole) -> &'static str {
    match role {
        wp_types::MessageRole::System => "system",
        wp_types::MessageRole::User => "user",
        wp_types::MessageRole::Assistant => "assistant",
        wp_types::MessageRole::Tool => "tool",
    }
}

/// Map one payload — an SSE frame, a bare line, or a whole document — onto events.
fn payload_events(payload: &Value) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    // Some responses carry the answer under `message` instead of `delta`.
    let body = payload
        .pointer("/choices/0/delta")
        .or_else(|| payload.pointer("/choices/0/message"));
    if let Some(text) = body
        .and_then(|body| body.get("content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        events.push(StreamEvent::Text {
            delta: text.to_owned(),
        });
    }
    if let Some(reasoning) = body
        .and_then(|body| body.get("reasoning_content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        events.push(StreamEvent::Reasoning {
            delta: reasoning.to_owned(),
        });
    }
    if let Some(usage) = payload.get("usage").filter(|usage| !usage.is_null()) {
        events.push(StreamEvent::Usage {
            usage: compat::usage(Some(usage)),
        });
    }
    events
}

impl Adapter for DeepSeekWeb {
    fn name(&self) -> ProviderName {
        ProviderName::DeepseekWeb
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
                http_json::send_json(&*self.http, ProviderName::DeepseekWeb, http_request).await?;
            Ok(ChatResponse {
                id: value
                    .get("id")
                    .and_then(Value::as_str)
                    .map_or_else(|| format!("deepseek-web-{}", self.clock.now_ms()), str::to_owned),
                provider: ProviderName::DeepseekWeb,
                model: request.model.clone(),
                content: value
                    .pointer("/choices/0/message/content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                finish_reason: compat::finish_reason(
                    value.pointer("/choices/0/finish_reason").and_then(Value::as_str),
                ),
                usage: compat::usage(value.get("usage")),
                latency_ms: self.clock.now_ms().saturating_sub(started_ms),
                tool_calls: None,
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
                .with_cancel(context.cancel_token());
            let response = match http_json::send(&*self.http, ProviderName::DeepseekWeb, http_request).await {
                Ok(response) => response,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let lines = sse::lines(response.into_byte_stream(), ProviderName::DeepseekWeb);
            futures::pin_mut!(lines);
            let mut saw_frame = false;
            let mut emitted = false;
            let mut whole = String::new();
            while let Some(line) = futures::StreamExt::next(&mut lines).await {
                if context.is_cancelled() {
                    yield Err(AdapterError::Aborted);
                    return;
                }
                let line = match line {
                    Ok(line) => line,
                    Err(error) => {
                        yield Err(error);
                        return;
                    }
                };
                whole.push_str(&line);
                let Some(payload) = sse::payload_json(&line) else {
                    continue;
                };
                saw_frame = true;
                for event in payload_events(&payload) {
                    emitted = true;
                    yield Ok(event);
                }
            }
            /*
             * The body never produced a frame, so it was one JSON document. Emit its
             * content, because that is the difference between "this provider does not
             * stream" and "this provider returned nothing".
             */
            if !saw_frame && !emitted {
                if let Some(document) = sse::single_document(&whole) {
                    for event in payload_events(&document) {
                        yield Ok(event);
                    }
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
        Box::pin(async move {
            Ok(account
                .session_cookie
                .as_deref()
                .is_some_and(|cookie| !cookie.is_empty())
                || account
                    .session_token
                    .as_deref()
                    .is_some_and(|token| !token.is_empty()))
        })
    }
}
