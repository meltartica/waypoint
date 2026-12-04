//! OpenAI Codex — **not** a GitHub product, despite the historical id.
//!
//! Ported from `providers/codex/adapter.ts`; the wire mapping lives in
//! [`crate::providers::responses_compat`]. Its OAuth token is a ChatGPT credential, so
//! inference goes to the ChatGPT backend, which speaks the **Responses** API and only over
//! SSE: `POST {base}/responses?client_version=…`, `originator: codex_cli_rs`, `store: false`.
//!
//! Four traps live here and each is a test in `tests/providers.rs`:
//!
//! 1. **`client_version` is a required QUERY PARAMETER**, not just a header (trap 25).
//! 2. **Tool definitions use the FLAT shape** (trap 26): the nested one is accepted as a
//!    tool with no name, so the model is offered something it cannot call.
//! 3. **`reasoning: {summary:"auto"}` only on the ChatGPT session path** (trap 27), and
//!    `max_output_tokens` only on the API-key path, which rejects `reasoning`.
//! 4. **`finishReason` must be `tool_calls` when a call was made**, or the agent loop
//!    answers with an empty reply.
//!
//! `chat()` reads the same SSE the stream does: the endpoint has no buffered mode at all, so
//! one request path keeps the two from disagreeing about what the wire said.

use std::sync::Arc;

use serde_json::Value;
use wp_types::{Account, ChatRequest, ChatResponse, ProviderName, StreamEvent, TokenUsage};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::headers;
use crate::http::{json as http_json, sse, with_query, ByteStream, BoxFuture, Clock, HttpRequest, Transport};
use crate::providers::responses_compat;
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ListedModel, ProviderCapabilities, ProviderSpec, QuotaSource,
};
use crate::token::TokenCounter;

/// The ChatGPT backend, when nothing overrides it.
pub const DEFAULT_ENDPOINT: &str = "https://chatgpt.com/backend-api/codex";

/// The platform API, used when the account stores an API key instead of a session.
pub const PLATFORM_ENDPOINT: &str = "https://api.openai.com/v1";

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::Codex,
        label: "OpenAI Codex".to_owned(),
        // Bills as OpenAI: the token is a ChatGPT credential, so models.dev files its
        // models under `openai` and the exact-id lookup matches with no translation.
        models_dev_id: Some("openai".to_owned()),
        credential: CredentialKind::Oauth,
        default_endpoint: Some(DEFAULT_ENDPOINT.to_owned()),
        endpoints: Vec::new(),
        models_url: Some("https://chatgpt.com/backend-api/codex/models".to_owned()),
        // The catalogue reads a different envelope and needs `client_version`, which a
        // bare URL cannot express.
        discovery: DiscoveryKind::Custom,
        quota: Some(QuotaSource::Codex),
        capabilities: ProviderCapabilities::new(true, true, false),
    }
}

/// The adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(Codex {
        http: env.http.clone(),
        clock: env.clock.clone(),
        counter: TokenCounter::new(),
        chatgpt_base: env.endpoints.codex_base.clone(),
        platform_base: env.endpoints.openai_base.clone(),
        client_version: env.endpoints.codex_client_version.clone(),
    })
}

/// Parse the Codex catalogue.
///
/// Two envelopes reach this: the ChatGPT backend's `{models:[{slug, display_name}]}` and, for
/// an API-key account, the platform API's `{data:[{id}]}`. Reading `data[].id` from the first
/// yields an empty array with HTTP 200, which surfaced as "Synced 0 models" rather than as an
/// error; [`crate::catalogue`] reads both.
pub fn models_from_catalogue(payload: &Value) -> Vec<ListedModel> {
    crate::spec::catalogue_ids(payload)
        .into_iter()
        .map(|id| ListedModel { id })
        .collect()
}

struct Codex {
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    counter: TokenCounter,
    chatgpt_base: String,
    platform_base: String,
    client_version: String,
}

impl Codex {
    /// Whether this account is a ChatGPT session rather than a platform API key.
    fn is_session(account: &Account) -> bool {
        account
            .access_token
            .as_deref()
            .is_some_and(|token| !token.is_empty())
    }

    fn token(account: &Account) -> Result<String, AdapterError> {
        account
            .access_token
            .clone()
            .or_else(|| account.api_key.clone())
            .filter(|token| !token.is_empty())
            .ok_or_else(|| {
                AdapterError::missing(
                    ProviderName::Codex,
                    "no ChatGPT token or OpenAI API key on this account",
                )
            })
    }

    /// The Responses URL. `client_version` rides on the ChatGPT path only.
    fn url(&self, account: &Account, session: bool) -> String {
        let base = match account.endpoint.as_deref() {
            Some(endpoint) if !crate::spec::is_sentinel(endpoint) && !endpoint.is_empty() => endpoint,
            _ if session => self.chatgpt_base.as_str(),
            _ => self.platform_base.as_str(),
        };
        let url = crate::http::join_url(base, "/responses");
        if session {
            with_query(&url, &[("client_version", self.client_version.as_str())])
        } else {
            url
        }
    }

    fn headers(&self, account: &Account, session: bool, token: &str) -> Vec<(String, String)> {
        let mut own = vec![headers::bearer(token)];
        if session {
            own.extend(headers::codex_identity(&self.client_version));
            let account_id = account
                .org_id
                .clone()
                .or_else(|| headers::chatgpt_account_id(token));
            if let Some(account_id) = account_id {
                own.push(("chatgpt-account-id".to_owned(), account_id));
            }
        } else {
            // The platform API neither needs nor expects the Codex identity.
            own.push(("Accept".to_owned(), "text/event-stream".to_owned()));
        }
        headers::merge(own, account.custom_headers.as_ref())
    }

    /// One round-trip, returned as raw bytes so `chat()` and `stream()` share it.
    async fn call(
        &self,
        request: &ChatRequest,
        account: &Account,
        context: &AdapterContext,
    ) -> Result<ByteStream, AdapterError> {
        let session = Self::is_session(account);
        let token = Self::token(account)?;
        let http_request =
            HttpRequest::json(self.url(account, session), &responses_compat::request_body(request, session))
                .headers(self.headers(account, session, &token))
                .with_cancel(context.cancel_token());
        let response = http_json::send(&*self.http, ProviderName::Codex, http_request).await?;
        Ok(response.into_byte_stream())
    }
}

impl Adapter for Codex {
    fn name(&self) -> ProviderName {
        ProviderName::Codex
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
            let body = self.call(request, account, context).await?;
            let mut accumulator = responses_compat::Accumulator::default();
            let mut response_id = request.model.clone();
            let mut model = request.model.clone();
            let mut usage = TokenUsage::default();
            let mut finish = wp_types::FinishReason::Stop;
            let frames = sse::sse_events(body, ProviderName::Codex);
            futures::pin_mut!(frames);
            while let Some(frame) = futures::StreamExt::next(&mut frames).await {
                let frame = frame?;
                let Ok(event) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                if event.get("type").and_then(Value::as_str) == Some("response.completed") {
                    let response = event.get("response").cloned().unwrap_or(Value::Null);
                    response_id = response
                        .get("id")
                        .and_then(Value::as_str)
                        .map_or(response_id, str::to_owned);
                    model = response
                        .get("model")
                        .and_then(Value::as_str)
                        .map_or(model, str::to_owned);
                    usage = responses_compat::usage_of(response.get("usage"));
                    finish = responses_compat::finished_with(response.get("output"));
                    responses_compat::absorb_completed(&mut accumulator, &response);

                    continue;
                }
                accumulator.absorb(responses_compat::stream_events(&event));
            }
            let content = std::mem::take(&mut accumulator.content);
            let tool_calls = accumulator.into_calls();
            Ok(ChatResponse {
                id: response_id,
                provider: ProviderName::Codex,
                model,
                content,
                // `tool_calls` when a call was made, or the loop answers nothing.
                finish_reason: if tool_calls.is_empty() {
                    finish
                } else {
                    wp_types::FinishReason::ToolCalls
                },
                usage,
                latency_ms: self.clock.now_ms().saturating_sub(started_ms),
                tool_calls: (!tool_calls.is_empty()).then_some(tool_calls),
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
            let body = match self.call(request, account, context).await {
                Ok(body) => body,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let mut response_id = request.model.clone();
            let mut model = request.model.clone();
            let frames = sse::sse_events(body, ProviderName::Codex);
            futures::pin_mut!(frames);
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
                let Ok(event) = serde_json::from_str::<Value>(&frame.data) else {
                    continue;
                };
                if event.get("type").and_then(Value::as_str) != Some("response.completed") {
                    for mapped in responses_compat::stream_events(&event) {
                        yield Ok(mapped);
                    }
                    continue;
                }
                let response = event.get("response").cloned().unwrap_or(Value::Null);
                response_id = response
                    .get("id")
                    .and_then(Value::as_str)
                    .map_or(response_id, str::to_owned);
                model = response
                    .get("model")
                    .and_then(Value::as_str)
                    .map_or(model, str::to_owned);
                let usage = responses_compat::usage_of(response.get("usage"));
                yield Ok(StreamEvent::Usage { usage });
                /*
                 * `done` carries the identity the protocol routes need to emit their own
                 * terminal frame; the finish reason reports `tool_calls` when the completed
                 * response contains calls, so the loop knows to run something.
                 */
                yield Ok(StreamEvent::Done {
                    finish_reason: responses_compat::finished_with(response.get("output")),
                    model: model.clone(),
                    id: response_id.clone(),
                    usage: Some(usage),
                });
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
        Box::pin(async move { Ok(Self::token(account).is_ok()) })
    }
}
