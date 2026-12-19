//! The one adapter for every provider that speaks OpenAI's `/chat/completions`.
//!
//! Ported from `openai-compatible.ts`. Seven adapters used to be seven
//! near-identical files (~24.6 KB) differing only in three booleans and a base URL:
//! `openai`, `deepseek`, `groq`, `mistral`, `xiaomi_mimo`, `opencode_zen`,
//! `opencode_go`. Each carried its own copy of the request body, the usage mapping
//! and the stream loop, so a fix to any of them (the abort pass-through, the cached
//! token mapping, the reasoning delta) had to be applied seven times and silently
//! drifted when it was not.
//!
//! The knobs below are the entire difference. Anything that needs more than a
//! boolean keeps its own adapter: `anthropic` and `google` have different wire
//! formats, `codex` needs four tool translations plus a `client_version` query
//! parameter, `github_copilot` mints its credential, and `deepseek_web` parses an
//! undocumented web API.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::{Account, ChatRequest, ChatResponse, ProviderName};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::capabilities;
use crate::headers;
use crate::http::{json as http_json, sse, join_url, BoxFuture, Clock, HttpRequest, Transport};
use crate::providers::compat;
use crate::spec::is_sentinel;
use crate::token::TokenCounter;

/// The knobs that distinguish one OpenAI-compatible provider from another.
#[derive(Debug, Clone, Copy)]
pub struct OpenAiLikeOptions {
    /// The id this registers as.
    pub provider: ProviderName,
    /// Base URL used when the account stores none.
    pub default_endpoint: &'static str,
    /// Send `stream_options: {include_usage: true}`.
    ///
    /// Off where the provider does not document the parameter: an unrecognised
    /// body field is a needless way to earn a 400, and the caller still accounts
    /// the request with its local estimate.
    pub stream_usage: bool,
    /// Send OpenCode's session header and user agent.
    pub opencode: bool,
}

/// One adapter for all of them.
pub struct OpenAiLike {
    options: OpenAiLikeOptions,
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    tools: bool,
    vision: bool,
    reasoning: bool,
    counter: TokenCounter,
}

impl OpenAiLike {
    /// Build it. Capabilities come from [`capabilities::effective`] rather than
    /// from the options, so there is one table for "what will this send".
    pub fn new(options: OpenAiLikeOptions, http: Arc<dyn Transport>, clock: Arc<dyn Clock>) -> Self {
        let effective = capabilities::effective(options.provider);
        Self {
            options,
            http,
            clock,
            tools: effective.tools,
            vision: effective.vision,
            reasoning: effective.reasoning,
            counter: TokenCounter::new(),
        }
    }

    /// The base URL: the account's override wins, unless it is a sentinel.
    fn base(&self, account: &Account) -> String {
        match account.endpoint.as_deref() {
            Some(endpoint) if !is_sentinel(endpoint) && !endpoint.is_empty() => endpoint.to_owned(),
            _ => self.options.default_endpoint.to_owned(),
        }
    }

    /// The chat-completions URL.
    fn url(&self, account: &Account) -> String {
        join_url(&self.base(account), "/chat/completions")
    }

    /// Headers, with the provider's own winning over the caller's overlay.
    ///
    /// The OpenCode session id is applied on the **stream** path too. The old
    /// adapter sent it only from `chat()`, so a streamed request lost both the
    /// session id and the account's custom headers.
    fn headers(
        &self,
        request: &ChatRequest,
        account: &Account,
        context: &AdapterContext,
    ) -> Vec<(String, String)> {
        let mut own = headers::credential_headers(self.options.provider, account);
        if self.options.opencode {
            if self.options.provider == ProviderName::OpencodeZen
                && crate::session::is_free_opencode_model(&request.model)
                && account.access_token.is_none()
                && account.api_key.is_none()
            {
                own.retain(|(name, _)| !name.eq_ignore_ascii_case("authorization"));
                own.push((
                    "Authorization".to_owned(),
                    format!("Bearer {}", crate::session::opencode::PUBLIC_KEY),
                ));
            }
            let id = crate::session::opencode_session_id(request, context.scope());
            own.extend(crate::session::opencode_headers(&id, account.org_id.as_deref()));
        }
        headers::merge(own, account.custom_headers.as_ref())
    }

    /// The request body.
    fn body(&self, request: &ChatRequest, stream: bool) -> Value {
        let mut body = json!({
            "model": request.model,
            "messages": compat::messages(request, self.vision),
            "stream": stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        if let Some(temperature) = request.temperature {
            body["temperature"] = json!(temperature);
        }
        // `top_p` was sent on the buffered path only in the TS adapter; kept
        // identical so a streamed and a buffered request are not different requests.
        if !stream {
            if let Some(top_p) = request.top_p {
                body["top_p"] = json!(top_p);
            }
        }
        if self.reasoning {
            if let Some(effort) = request.reasoning_effort.as_deref() {
                body["reasoning_effort"] = json!(effort);
            }
        }
        if stream && self.options.stream_usage {
            body["stream_options"] = json!({ "include_usage": true });
        }
        if self.tools {
            if let Some(tools) = request.tools.as_deref().filter(|tools| !tools.is_empty()) {
                body["tools"] = json!(headers::render_tools(self.options.provider, tools));
            }
            if let Some(choice) = request.tool_choice.as_ref() {
                body["tool_choice"] = headers::render_tool_choice(choice);
            }
        }
        body
    }

    /// Turn a buffered response into the normalized shape.
    fn read_response(
        &self,
        value: &Value,
        request: &ChatRequest,
        started_ms: u64,
    ) -> Result<ChatResponse, AdapterError> {
        let choice = value.pointer("/choices/0").ok_or_else(|| {
            AdapterError::decode(self.options.provider, "the response carried no choices")
        })?;
        let content = choice
            .pointer("/message/content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let calls = if self.tools {
            compat::tool_calls(choice.pointer("/message/tool_calls"))
        } else {
            None
        };
        let mut finish = compat::finish_reason(
            choice
                .get("finish_reason")
                .and_then(Value::as_str),
        );
        if calls.is_some() {
            finish = wp_types::FinishReason::ToolCalls;
        }
        Ok(ChatResponse {
            id: value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            provider: self.options.provider,
            model: value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(request.model.as_str())
                .to_owned(),
            content,
            finish_reason: finish,
            usage: compat::usage(value.get("usage")),
            latency_ms: self.clock.now_ms().saturating_sub(started_ms),
            tool_calls: calls,
        })
    }
}

impl Adapter for OpenAiLike {
    fn name(&self) -> ProviderName {
        self.options.provider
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
                .headers(self.headers(request, account, context))
                .with_cancel(context.cancel_token());
            let value =
                http_json::send_json(&*self.http, self.options.provider, http_request).await?;
            self.read_response(&value, request, started_ms)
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
                .headers(self.headers(request, account, context))
                .with_cancel(context.cancel_token())
                .header("Accept", "text/event-stream");
            let response = match http_json::send(&*self.http, self.options.provider, http_request).await {
                Ok(response) => response,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let frames = sse::sse_events(response.into_byte_stream(), self.options.provider);
            futures::pin_mut!(frames);
            while let Some(frame) = futures::StreamExt::next(&mut frames).await {
                if context.is_cancelled() {
                    yield Err(AdapterError::Aborted);
                    return;
                }
                match frame {
                    Ok(frame) => {
                        // The OpenAI surface's terminator, checked here because a
                        // parser that ate it could not tell a clean end from a
                        // truncated stream.
                        if frame.data.trim() == "[DONE]" {
                            return;
                        }
                        let Ok(payload) = serde_json::from_str::<Value>(&frame.data) else {
                            continue;
                        };
                        for event in compat::stream_events(&payload) {
                            yield Ok(event);
                        }
                    }
                    Err(error) => {
                        yield Err(error);
                        return;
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
        // A non-empty key is the whole check for an api-key provider: there is no
        // second credential to exchange, and a live probe would cost a request.
        Box::pin(async move { Ok(account.api_key.as_deref().is_some_and(|key| !key.is_empty())) })
    }
}
