//! Google Gemini's Generative Language API.
//!
//! Ported from `providers/google/adapter.ts`, which used the SDK's `startChat` /
//! `sendMessageStream`. That SDK is replaced by the two real endpoints:
//!
//! ```text
//! POST {base}/models/{model}:generateContent?key=KEY
//! POST {base}/models/{model}:streamGenerateContent?alt=sse&key=KEY
//! ```
//!
//! Two facts are the whole reason this provider is not "another OpenAI clone":
//!
//! - **The key goes in the query string.** There is no auth header at all, which is also
//!   why the declarative discovery kind is `query-key`.
//! - **No `functionDeclarations` is ever built.** The spec declares `tools: false` and the
//!   adapter sends no tool block, so a `tools` array in the request would be silently
//!   ignored. (A response can still *contain* a `functionCall` part; the mapping in
//!   [`crate::providers::gemini_compat`] surfaces it rather than dropping it.)
//!
//! Bodies are flattened to text: this adapter builds no `inlineData` parts, which is why
//! [`crate::capabilities::effective`] says Google has no vision even though the spec
//! claims it.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::{
    content_to_text, Account, ChatRequest, ChatResponse, MessageRole, ProviderName, StreamEvent,
};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::headers;
use crate::http::{json as http_json, sse, with_query, BoxFuture, Clock, HttpRequest, Transport};
use crate::providers::gemini_compat as mapping;
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderEndpoint, ProviderSpec,
};
use crate::token::TokenCounter;

/// The API root the two generation methods hang off.
pub const DEFAULT_ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta";

/// The suffix the TS spec's `defaultEndpoint` carries.
///
/// It names a *variant*, not a path the generation methods live under. Keeping it in the
/// spec and stripping it here is deliberate: the dashboard shows what the TS spec showed,
/// and the adapter does not build `…/interactions/models/…`.
pub const SPEC_SUFFIX: &str = "/interactions";

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::Google,
        label: "Google Gemini".to_owned(),
        models_dev_id: Some("google".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some(format!("{DEFAULT_ENDPOINT}{SPEC_SUFFIX}")),
        endpoints: vec![ProviderEndpoint::new(
            "Gemini",
            &format!("{DEFAULT_ENDPOINT}{SPEC_SUFFIX}"),
        )],
        models_url: Some("https://generativelanguage.googleapis.com/v1/models".to_owned()),
        discovery: DiscoveryKind::QueryKey {
            path: "/v1/models".to_owned(),
        },
        quota: None,
        // No tools: no `functionDeclarations` is built.
        capabilities: ProviderCapabilities::new(false, true, false),
    }
}

/// The adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(Gemini {
        http: env.http.clone(),
        clock: env.clock.clone(),
        counter: TokenCounter::new(),
    })
}

struct Gemini {
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    counter: TokenCounter,
}

impl Gemini {
    /// The API root: the account's override wins, with the spec's suffix removed.
    fn base(&self, account: &Account) -> String {
        let raw = match account.endpoint.as_deref() {
            Some(endpoint) if !crate::spec::is_sentinel(endpoint) && !endpoint.is_empty() => endpoint,
            _ => DEFAULT_ENDPOINT,
        };
        let trimmed = raw.trim_end_matches('/');
        trimmed
            .strip_suffix(SPEC_SUFFIX)
            .unwrap_or(trimmed)
            .trim_end_matches('/')
            .to_owned()
    }

    /// The generation URL, with the key in the query string.
    fn url(&self, account: &Account, model: &str, stream: bool) -> String {
        let method = if stream {
            "streamGenerateContent"
        } else {
            "generateContent"
        };
        let url = format!("{}/models/{model}:{method}", self.base(account));
        let key = account.api_key.clone().unwrap_or_default();
        if stream {
            with_query(&url, &[("alt", "sse"), ("key", &key)])
        } else {
            with_query(&url, &[("key", &key)])
        }
    }

    fn body(&self, request: &ChatRequest) -> Value {
        let mut contents: Vec<Value> = Vec::new();
        let mut system: Option<String> = None;
        for message in &request.messages {
            if message.role == MessageRole::System {
                system = Some(content_to_text(&message.content));
                continue;
            }
            contents.push(json!({
                "role": if message.role == MessageRole::Assistant { "model" } else { "user" },
                "parts": [{ "text": content_to_text(&message.content) }],
            }));
        }
        let mut body = json!({ "contents": contents });
        if let Some(system) = system.filter(|system| !system.is_empty()) {
            body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
        }
        let mut config = json!({});
        if let Some(max_tokens) = request.max_tokens {
            config["maxOutputTokens"] = json!(max_tokens);
        }
        if let Some(temperature) = request.temperature {
            config["temperature"] = json!(temperature);
        }
        if let Some(top_p) = request.top_p {
            config["topP"] = json!(top_p);
        }
        if !config.as_object().is_some_and(|map| map.is_empty()) {
            body["generationConfig"] = config;
        }
        body
    }

    fn headers(&self, account: &Account) -> Vec<(String, String)> {
        // No credential header: the key is in the query string.
        headers::merge(Vec::new(), account.custom_headers.as_ref())
    }
}

impl Adapter for Gemini {
    fn name(&self) -> ProviderName {
        ProviderName::Google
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
            let http_request =
                HttpRequest::json(self.url(account, &request.model, false), &self.body(request))
                    .headers(self.headers(account))
                    .with_cancel(context.cancel_token());
            let value =
                http_json::send_json(&*self.http, ProviderName::Google, http_request).await?;
            let mut tool_index = 0;
            let events = mapping::part_events(&value, &mut tool_index);
            let content: String = events
                .iter()
                .filter_map(|event| match event {
                    StreamEvent::Text { delta } => Some(delta.as_str()),
                    _ => None,
                })
                .collect();
            Ok(ChatResponse {
                id: format!("gemini-{}", self.clock.now_ms()),
                provider: ProviderName::Google,
                model: request.model.clone(),
                content,
                finish_reason: mapping::finish_reason(
                    value
                        .pointer("/candidates/0/finishReason")
                        .and_then(Value::as_str),
                ),
                usage: mapping::usage_of(value.get("usageMetadata")),
                latency_ms: self.clock.now_ms().saturating_sub(started_ms),
                // No tools were offered, so a call here could not be executed by anyone.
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
            let http_request =
                HttpRequest::json(self.url(account, &request.model, true), &self.body(request))
                    .headers(self.headers(account))
                    .with_cancel(context.cancel_token())
                    .header("Accept", "text/event-stream");
            let response =
                match http_json::send(&*self.http, ProviderName::Google, http_request).await {
                    Ok(response) => response,
                    Err(error) => {
                        yield Err(error);
                        return;
                    }
                };
            let frames = sse::sse_events(response.into_byte_stream(), ProviderName::Google);
            futures::pin_mut!(frames);
            let mut tool_index = 0;
            let mut model = request.model.clone();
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
                let Ok(chunk) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                if let Some(name) = chunk.get("modelVersion").and_then(Value::as_str) {
                    model = name.to_owned();
                }
                for event in mapping::part_events(&chunk, &mut tool_index) {
                    yield Ok(event);
                }
                // Usage arrives on the last frames; the caller keeps the last one, so an
                // early partial count cannot win.
                if let Some(meta) = chunk.get("usageMetadata").filter(|meta| !meta.is_null()) {
                    yield Ok(StreamEvent::Usage { usage: mapping::usage_of(Some(meta)) });
                }
                if let Some(reason) = chunk
                    .pointer("/candidates/0/finishReason")
                    .and_then(Value::as_str)
                {
                    yield Ok(StreamEvent::Done {
                        finish_reason: mapping::finish_reason(Some(reason)),
                        model: model.clone(),
                        id: String::new(),
                        usage: None,
                    });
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
