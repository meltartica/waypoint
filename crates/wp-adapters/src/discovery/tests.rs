//! Test doubles for the discovery request, and the two shapes of test that use them.
//!
//! Everything here hangs off [`crate::Transport`]: a provider's catalogue request is one
//! `HttpRequest`, so a recording transport is enough to assert the URL, the headers and the
//! absence of a request entirely — which is the assertion that matters most, because a
//! "nothing to ask" provider that sends something anyway is how a 401 from an unrelated host
//! gets read as a bad key.
//!
//! Split three ways to stay inside the line budget: [`dialects`] covers the four ways a
//! provider spells "here is my key", [`failures`] covers what a provider says when it
//! refuses, and this file holds the doubles both of them share.

#![allow(dead_code)]

mod dialects;
mod failures;

use std::sync::{Arc, Mutex};

use futures::executor::block_on;
use wp_types::{Account, ProviderName};

use crate::http::{Clock, HttpRequest, HttpResponse, Transport, TransportError};
use crate::oauth::{DeviceCodeGrant, MintedToken, OAuthClient, OAuthTokens, PollResult};
use crate::registry::{build_registry, Env};
use crate::spec::ProviderSpec;
use crate::AdapterError;

/// A transport that answers one scripted reply and remembers what it was asked.
#[derive(Default)]
pub struct Recorder {
    /// The status and body to answer with.
    pub answer: (u16, String),
    /// Every request, in order.
    pub seen: Mutex<Vec<HttpRequest>>,
    /// When set, the call fails instead of answering.
    pub fail: Option<String>,
}

impl Recorder {
    /// A recorder that answers `status` with `body`.
    pub fn new(status: u16, body: &str) -> Self {
        Self {
            answer: (status, body.to_owned()),
            seen: Mutex::new(Vec::new()),
            fail: None,
        }
    }

    /// A recorder whose call fails at the transport layer.
    pub fn failing(detail: &str) -> Self {
        Self { fail: Some(detail.to_owned()), ..Self::default() }
    }

    /// Every request seen.
    pub fn requests(&self) -> Vec<HttpRequest> {
        self.seen.lock().expect("mutex").clone()
    }

    /// The one request seen, which is the usual case.
    pub fn only(&self) -> HttpRequest {
        let seen = self.requests();
        assert_eq!(seen.len(), 1, "expected exactly one request, saw {}", seen.len());
        seen.into_iter().next().expect("one request")
    }

    /// The value of a request header, case-insensitively.
    pub fn header(&self, name: &str) -> Option<String> {
        self.only()
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    }
}

impl Transport for Recorder {
    fn send(&self, request: HttpRequest) -> crate::BoxFuture<'static, Result<HttpResponse, TransportError>> {
        let fail = self.fail.clone();
        let answer = {
            self.seen.lock().expect("mutex").push(request);
            self.answer.clone()
        };
        Box::pin(async move {
            match fail {
                Some(detail) => Err(TransportError::Other(detail)),
                None => Ok(HttpResponse::buffered(answer.0, answer.1.into_bytes())),
            }
        })
    }
}

/// The Copilot token exchange, counting how often it ran.
#[derive(Default)]
pub struct Minter {
    /// How many times a token was minted.
    pub calls: Mutex<u32>,
}

impl Minter {
    /// How many mints happened.
    pub fn calls(&self) -> u32 {
        *self.calls.lock().expect("mutex")
    }
}

impl OAuthClient for Minter {
    fn start_device_flow<'a>(
        &'a self,
        provider: ProviderName,
        _scopes: &'a [String],
    ) -> crate::BoxFuture<'a, Result<DeviceCodeGrant, AdapterError>> {
        Box::pin(async move { Err(AdapterError::MissingCredential { provider, detail: "unused".into() }) })
    }

    fn poll_device_flow<'a>(
        &'a self,
        _device_code: &'a str,
    ) -> crate::BoxFuture<'a, Result<PollResult, AdapterError>> {
        Box::pin(async move { Ok(PollResult::Pending { interval: None }) })
    }

    fn mint_copilot_token<'a>(
        &'a self,
        _github_token: &'a str,
    ) -> crate::BoxFuture<'a, Result<MintedToken, AdapterError>> {
        *self.calls.lock().expect("mutex") += 1;
        Box::pin(async move { Ok(MintedToken::new("copilot-minted", Some(1_900_000_000))) })
    }

    fn authorization_url(
        &self,
        _redirect_uri: &str,
        _code_challenge: &str,
        _state: &str,
    ) -> Result<String, AdapterError> {
        Ok("https://example.invalid/authorize".to_owned())
    }

    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        _redirect_uri: &'a str,
        _code_verifier: &'a str,
    ) -> crate::BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async move {
            Ok(OAuthTokens { access_token: code.to_owned(), ..OAuthTokens::default() })
        })
    }

    fn refresh<'a>(
        &'a self,
        provider: ProviderName,
        _refresh_token: Option<&'a str>,
        _github_token: Option<&'a str>,
    ) -> crate::BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async move { Err(AdapterError::MissingCredential { provider, detail: "unused".into() }) })
    }
}

/// A clock that advances a fixed step per reading, so latency is never zero by accident.
pub struct Ticking(pub Mutex<u64>);

impl Clock for Ticking {
    fn now_unix(&self) -> i64 {
        1_800_000_000
    }

    fn now_ms(&self) -> u64 {
        let mut now = self.0.lock().expect("mutex");
        *now += 7;
        *now
    }
}

/// An account for `provider`, holding the credential that provider expects.
pub fn account(provider: ProviderName) -> Account {
    let mut account = crate::router::tests_support::account("account-1", provider);
    account.api_key = Some("key-1".to_owned());
    account
}

/// The registry's own spec for `provider`, so a test never restates provider policy.
pub fn spec(provider: ProviderName) -> ProviderSpec {
    let unused: Arc<dyn Transport> = Arc::new(Recorder::new(200, "{}"));
    let registry = build_registry(Env::new(unused));
    registry.spec(provider).cloned().expect("the provider is in the registry").clone()
}

/// The dependencies a test wires around one transport.
pub struct Harness {
    /// The recording transport.
    pub transport: Arc<Recorder>,
    /// The token exchange.
    pub oauth: Minter,
    /// The minted-token cache.
    pub tokens: crate::oauth::MemoryTokenStore,
    /// The clock.
    pub clock: Ticking,
}

impl Harness {
    /// A harness around a transport that answers `status` with `body`.
    pub fn answering(status: u16, body: &str) -> Self {
        Self {
            transport: Arc::new(Recorder::new(status, body)),
            oauth: Minter::default(),
            tokens: crate::oauth::MemoryTokenStore::new(),
            clock: Ticking(Mutex::new(0)),
        }
    }

    /// A harness around a transport that fails.
    pub fn failing(detail: &str) -> Self {
        Self {
            transport: Arc::new(Recorder::failing(detail)),
            oauth: Minter::default(),
            tokens: crate::oauth::MemoryTokenStore::new(),
            clock: Ticking(Mutex::new(0)),
        }
    }

    /// Ask `provider` over `account`.
    pub fn fetch(
        &self,
        provider: ProviderName,
        account: &Account,
    ) -> Result<crate::discovery::Discovery, crate::discovery::DiscoveryError> {
        let deps = crate::discovery::DiscoveryDeps {
            transport: self.transport.as_ref(),
            oauth: &self.oauth,
            tokens: &self.tokens,
            clock: &self.clock,
            codex_client_version: "0.149.0",
        };
        block_on(crate::discovery::fetch_catalogue(&deps, &spec(provider), account))
    }
}
