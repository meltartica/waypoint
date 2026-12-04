//! GitHub Copilot: a GitHub token is **not** the inference credential.
//!
//! Ported from `providers/github-copilot/adapter.ts`. The one thing that must not be
//! lost in the port: `api.githubcopilot.com` does not accept the GitHub OAuth token
//! that sign-in stored. It accepts a short-lived Copilot token, minted from it at
//! `copilot_internal/v2/token`, which expires within the hour. So every request
//! exchanges first, and `validate_config` exchanges **too** — an account with no
//! Copilot subscription must fail validation instead of looking healthy and 401ing at
//! inference.
//!
//! The endpoint also gates on the editor identity, so a bare `Authorization` header is
//! rejected; see [`crate::headers::copilot_identity`].
//!
//! ## The one departure
//!
//! TS re-minted on every request because "there is nowhere on `Account` to cache that
//! second token". Here [`crate::oauth::TokenStore`] caches it under its own expiry, and
//! the adapter still mints on a miss — with `NoTokenStore` that is the TS behaviour
//! exactly, and it is what the test uses to prove the request carries the minted token.

use std::sync::Arc;

use serde_json::{json, Value};
use wp_types::{Account, ChatRequest, ChatResponse, ProviderName, StreamEvent};

use crate::adapter::{Adapter, AdapterContext, AdapterError, EventStream};
use crate::headers;
use crate::http::{json as http_json, sse, join_url, BoxFuture, Clock, HttpRequest, Transport};
use crate::oauth::{OAuthClient, TokenStore};
use crate::providers::compat;
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ListedModel, ProviderCapabilities, ProviderSpec, QuotaSource,
};
use crate::token::TokenCounter;

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::GithubCopilot,
        label: "GitHub Copilot".to_owned(),
        models_dev_id: Some("github-copilot".to_owned()),
        credential: CredentialKind::Oauth,
        default_endpoint: Some("https://api.githubcopilot.com".to_owned()),
        endpoints: Vec::new(),
        // The catalogue needs a Copilot token minted from the GitHub token first,
        // which a URL cannot express.
        models_url: Some("https://api.githubcopilot.com/models".to_owned()),
        discovery: DiscoveryKind::Custom,
        quota: Some(QuotaSource::GithubCopilot),
        capabilities: ProviderCapabilities::new(false, false, false),
    }
}

/// The adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(Copilot {
        http: env.http.clone(),
        clock: env.clock.clone(),
        oauth: env.oauth.clone(),
        tokens: env.tokens.clone(),
        base: env.endpoints.copilot_base.clone(),
        counter: TokenCounter::new(),
    })
}

/// Parse the Copilot catalogue.
///
/// Rows the owner has not opted into (`policy.state == "disabled"`) are dropped, and
/// nothing else is inferred: a catalogue is not an entitlement list (AGENTS.md trap
/// 24). Of 56 listed models only the `gpt-4o` family actually served, and both
/// `enabled` rows and rows with no policy answered 400. The Test button is the only
/// truthful check.
pub fn models_from_catalogue(payload: &Value) -> Vec<ListedModel> {
    crate::spec::catalogue_ids(payload)
        .into_iter()
        .map(|id| ListedModel { id })
        .collect()
}

struct Copilot {
    http: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    oauth: Arc<dyn OAuthClient>,
    tokens: Arc<dyn TokenStore>,
    base: String,
    counter: TokenCounter,
}

impl Copilot {
    fn url(&self, account: &Account) -> String {
        let base = match account.endpoint.as_deref() {
            Some(endpoint) if !crate::spec::is_sentinel(endpoint) && !endpoint.is_empty() => endpoint,
            _ => self.base.as_str(),
        };
        join_url(base, "/chat/completions")
    }

    /// The GitHub token stored at sign-in. Not usable for inference by itself.
    fn github_token(account: &Account) -> Option<String> {
        account
            .access_token
            .clone()
            .or_else(|| account.api_key.clone())
            .filter(|token| !token.is_empty())
    }

    /// The credential inference actually accepts.
    async fn minted_token(&self, account: &Account) -> Result<String, AdapterError> {
        let now = self.clock.now_unix();
        if let Some(minted) = self
            .tokens
            .minted(ProviderName::GithubCopilot, &account.id, now)
        {
            return Ok(minted.token);
        }
        let github = Self::github_token(account).ok_or_else(|| {
            AdapterError::missing(ProviderName::GithubCopilot, "no GitHub token on this account")
        })?;
        let minted = self.oauth.mint_copilot_token(&github).await?;
        self.tokens
            .remember(ProviderName::GithubCopilot, &account.id, minted.clone(), now);
        Ok(minted.token)
    }

    fn headers(
        &self,
        account: &Account,
        minted: &str,
    ) -> Vec<(String, String)> {
        let mut own = vec![headers::copilot_authorization(minted)];
        own.extend(headers::copilot_identity());
        headers::merge(own, account.custom_headers.as_ref())
    }

    fn body(&self, request: &ChatRequest, stream: bool) -> Value {
        let mut body = json!({
            "model": request.model,
            "messages": compat::messages(request, false),
            "stream": stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        if let Some(temperature) = request.temperature {
            body["temperature"] = json!(temperature);
        }
        // No `tools`, no `stream_options`: the TS adapter sent neither, and an
        // unrecognised body field is a needless way to earn a 400.
        body
    }
}

impl Adapter for Copilot {
    fn name(&self) -> ProviderName {
        ProviderName::GithubCopilot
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
            // Minted BEFORE the request: this is the invariant, and it is why the
            // token exchange is not hidden inside a header helper.
            let minted = self.minted_token(account).await?;
            let http_request = HttpRequest::json(self.url(account), &self.body(request, false))
                .headers(self.headers(account, &minted))
                .with_cancel(context.cancel_token());
            let value =
                http_json::send_json(&*self.http, ProviderName::GithubCopilot, http_request).await?;
            let choice = value.pointer("/choices/0").ok_or_else(|| {
                AdapterError::decode(ProviderName::GithubCopilot, "the response carried no choices")
            })?;
            Ok(ChatResponse {
                id: value
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                provider: ProviderName::GithubCopilot,
                model: value
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or(request.model.as_str())
                    .to_owned(),
                content: choice
                    .pointer("/message/content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                finish_reason: compat::finish_reason(
                    choice.get("finish_reason").and_then(Value::as_str),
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
            let minted = match self.minted_token(account).await {
                Ok(token) => token,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let http_request = HttpRequest::json(self.url(account), &self.body(request, true))
                .headers(self.headers(account, &minted))
                .with_cancel(context.cancel_token())
                .header("Accept", "text/event-stream");
            let response = match http_json::send(&*self.http, ProviderName::GithubCopilot, http_request).await {
                Ok(response) => response,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let frames = sse::sse_events(response.into_byte_stream(), ProviderName::GithubCopilot);
            futures::pin_mut!(frames);
            while let Some(frame) = futures::StreamExt::next(&mut frames).await {
                if context.is_cancelled() {
                    yield Err(AdapterError::Aborted);
                    return;
                }
                match frame {
                    Ok(frame) => {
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

    fn supports_stream(&self) -> bool {
        true
    }

    fn validate_config<'a>(
        &'a self,
        account: &'a Account,
        _context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<bool, AdapterError>> {
        Box::pin(async move {
            let Some(github) = Self::github_token(account) else {
                return Ok(false);
            };
            // Exchange, do not just check presence: the token alone cannot infer, and
            // an account with no subscription must fail here rather than at inference.
            match self.oauth.mint_copilot_token(&github).await {
                Ok(minted) => {
                    self.tokens.remember(
                        ProviderName::GithubCopilot,
                        &account.id,
                        minted,
                        self.clock.now_unix(),
                    );
                    Ok(true)
                }
                Err(_) => Ok(false),
            }
        })
    }
}

/// The stream event type, re-exported for the tests that drive it.
pub type CopilotEvent = StreamEvent;
