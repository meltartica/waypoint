//! Test doubles: a recording transport, scripted adapters, and one `Account` factory.
//!
//! The repository rule is that tests need no network, credential or Docker. That is
//! enforced structurally rather than by discipline: every adapter reaches the outside world
//! only through [`wp_adapters::Transport`], so a fake transport is enough to assert the exact
//! method, URL, headers and body of any provider's request, and every router invariant can
//! be driven without a socket.
//!
//! Split into submodules because a single support file crossed the 300-line budget:
//! [`oauth`] fakes the credential exchange, [`scripted`] is the adapter whose counters prove
//! what the router did and did not call, and [`observer`] records attempts and failures.

#![allow(dead_code, unused_imports)]

pub mod observer;
pub mod oauth;
pub mod scripted;

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use bytes::Bytes;

use wp_adapters::{
    Body, BoxFuture, Clock, Env, HttpRequest, HttpResponse, ProviderName, Router, RoutingAccount,
    Transport, TransportError,
};
use wp_types::{Account, ChatRequest};

pub use observer::{drain, RecordingObserver};
pub use oauth::FakeOAuth;
pub use scripted::{Script, Scripted};

/// What one queued reply should be.
#[derive(Clone)]
pub enum Reply {
    /// A buffered body with this status.
    Body(u16, String),
    /// A streamed body delivered in these chunks, byte for byte.
    Chunks(u16, Vec<String>),
    /// A 2xx JSON body.
    Json(String),
}

/// A transport that records every request and answers from a queue.
#[derive(Clone, Default)]
pub struct FakeTransport {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Default)]
struct Inner {
    requests: Vec<HttpRequest>,
    replies: VecDeque<Reply>,
}

impl FakeTransport {
    /// An empty transport.
    pub fn new() -> Self {
        Self::default()
    }

    /// Queue one reply.
    pub fn push(&self, reply: Reply) {
        self.inner.lock().unwrap().replies.push_back(reply);
    }

    /// Queue a 2xx JSON reply.
    pub fn push_json(&self, body: &str) {
        self.push(Reply::Json(body.to_owned()));
    }

    /// Queue an error reply.
    pub fn push_error(&self, status: u16, body: &str) {
        self.push(Reply::Body(status, body.to_owned()));
    }

    /// Queue a streamed reply, one HTTP chunk per element.
    pub fn push_stream(&self, chunks: &[String]) {
        self.push(Reply::Chunks(200, chunks.to_vec()));
    }

    /// Every request seen so far.
    pub fn requests(&self) -> Vec<HttpRequest> {
        self.inner.lock().unwrap().requests.clone()
    }

    /// The last request seen.
    pub fn last(&self) -> HttpRequest {
        self.requests().pop().expect("a request must have been made")
    }

    /// How many requests were made.
    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().requests.len()
    }
}

impl Transport for FakeTransport {
    fn send(&self, request: HttpRequest) -> BoxFuture<'static, Result<HttpResponse, TransportError>> {
        let reply = {
            let mut inner = self.inner.lock().unwrap();
            inner.requests.push(request);
            inner.replies.pop_front()
        };
        Box::pin(async move {
            match reply {
                Some(Reply::Body(status, body)) => {
                    Ok(HttpResponse::buffered(status, body.into_bytes()))
                }
                Some(Reply::Json(body)) => Ok(HttpResponse::buffered(200, body.into_bytes())),
                Some(Reply::Chunks(status, chunks)) => {
                    let stream = futures::stream::iter(
                        chunks
                            .into_iter()
                            .map(|chunk| Ok(Bytes::from(chunk.into_bytes())))
                            .collect::<Vec<_>>(),
                    );
                    Ok(HttpResponse {
                        status,
                        body: Body::Stream(Box::pin(stream)),
                    })
                }
                None => Ok(HttpResponse::buffered(
                    500,
                    b"{\"error\":{\"message\":\"the test queued no reply\"}}".to_vec(),
                )),
            }
        })
    }
}

/// A clock that never moves, so latency and expiry assertions are exact.
#[derive(Clone, Copy)]
pub struct FrozenClock(pub i64);

impl Clock for FrozenClock {
    fn now_unix(&self) -> i64 {
        self.0
    }

    fn now_ms(&self) -> u64 {
        0
    }
}

/// An environment wired to `http`, with a fake OAuth client and no token cache.
pub fn env(http: Arc<FakeTransport>) -> Env {
    Env {
        oauth: Arc::new(FakeOAuth::minting("copilot-token")),
        http,
        tokens: Arc::new(wp_adapters::oauth::NoTokenStore),
        clock: Arc::new(FrozenClock(1_800_000_000)),
        endpoints: Default::default(),
    }
}

/// A live account for `provider`, with an API key.
pub fn account(id: &str, provider: ProviderName) -> Account {
    Account {
        id: id.to_owned(),
        created_by_user_id: None,
        provider,
        active: true,
        priority: None,
        last_used_at: None,
        created_at: "2026-01-01T00:00:00Z".to_owned(),
        api_key: Some(format!("key-{id}")),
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
        custom_headers: None::<BTreeMap<String, String>>,
    }
}

/// An account with no credential at all, for the missing-credential paths.
pub fn bare_account(id: &str, provider: ProviderName) -> Account {
    Account {
        api_key: None,
        ..account(id, provider)
    }
}

/// An account paired with the models it claims.
pub fn routed(account: Account, models: &[&str]) -> RoutingAccount {
    RoutingAccount::new(
        account,
        models.iter().map(|model| (*model).to_owned()).collect(),
    )
}

/// A minimal chat request.
pub fn request(model: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_owned(),
        messages: vec![wp_types::Message {
            role: wp_types::MessageRole::User,
            content: wp_types::MessageContent::Text("hello".to_owned()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }],
        ..ChatRequest::default()
    }
}

/// A context with no cancellation.
pub fn context() -> wp_adapters::AdapterContext {
    wp_adapters::AdapterContext::new()
}

/// A router over the given adapters.
pub fn router(adapters: &[Arc<dyn wp_adapters::Adapter>]) -> Router {
    let mut map: std::collections::HashMap<ProviderName, Arc<dyn wp_adapters::Adapter>> =
        std::collections::HashMap::new();
    for adapter in adapters {
        map.insert(adapter.name(), adapter.clone());
    }
    Router::new(map, Arc::new(FrozenClock(1_800_000_000)))
}
