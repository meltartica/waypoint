//! The start/callback state machine, offline.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::oidc::OidcTransport;
use crate::oidc::test_support::{config, rsa_jwks, sign_rs256};
use crate::test_support::block_on;

const NOW_MS: i64 = 1_700_000_000_000;
const NOW_SECONDS: i64 = NOW_MS / 1000;
const KID: &str = "rsa-1";

#[derive(Default)]
struct FakeStateStore {
    rows: Mutex<HashMap<String, StateSnapshot>>,
    saves: AtomicUsize,
}

impl FakeStateStore {
    fn len(&self) -> usize {
        self.rows.lock().expect("mutex").len()
    }
}

impl OidcStateStore for FakeStateStore {
    fn take<'a>(&'a self, state: &'a str) -> BoxFuture<'a, Option<StateSnapshot>> {
        Box::pin(async move { self.rows.lock().expect("mutex").remove(state) })
    }

    fn save<'a>(&'a self, row: &'a NewState) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.saves.fetch_add(1, Ordering::SeqCst);
            self.rows.lock().expect("mutex").insert(
                row.state.clone(),
                StateSnapshot {
                    code_verifier: row.code_verifier.clone(),
                    nonce: row.nonce.clone(),
                    redirect_to: row.redirect_to.clone(),
                    expires_at_ms: row.expires_at_ms,
                },
            );
        })
    }
}

struct FakeTransport {
    token_response: Mutex<Value>,
    forms: Mutex<Vec<String>>,
}

impl FakeTransport {
    fn new(token_response: Value) -> Arc<Self> {
        Arc::new(Self { token_response: Mutex::new(token_response), forms: Mutex::new(Vec::new()) })
    }

    fn set_token(&self, value: Value) {
        *self.token_response.lock().expect("mutex") = value;
    }

    fn last_form(&self) -> String {
        self.forms
            .lock()
            .expect("mutex")
            .last()
            .cloned()
            .unwrap_or_default()
    }
}

impl OidcTransport for FakeTransport {
    fn get_json<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Value, OidcError>> {
        Box::pin(async move {
            if url.ends_with(".well-known/openid-configuration") {
                Ok(json!({
                    "issuer": "https://idp.test",
                    "authorization_endpoint": "https://idp.test/authorize",
                    "token_endpoint": "https://idp.test/token",
                    "jwks_uri": "https://idp.test/jwks",
                    "id_token_signing_alg_values_supported": ["RS256"],
                }))
            } else {
                Ok(rsa_jwks(KID))
            }
        })
    }

    fn post_form<'a>(
        &'a self,
        _url: &'a str,
        form: &'a str,
        basic_auth: Option<(&'a str, &'a str)>,
    ) -> BoxFuture<'a, Result<Value, OidcError>> {
        Box::pin(async move {
            assert_eq!(basic_auth, Some(("client-abc", "shh")), "a confidential client authenticates");
            self.forms.lock().expect("mutex").push(form.to_owned());
            Ok(self.token_response.lock().expect("mutex").clone())
        })
    }
}

fn claims_for(nonce: &str, email: &str) -> Value {
    json!({
        "iss": "https://idp.test",
        "aud": "client-abc",
        "azp": "client-abc",
        "sub": "sub-1",
        "email": email,
        "name": "A User",
        "nonce": nonce,
        "iat": NOW_SECONDS,
        "exp": NOW_SECONDS + 600,
        "groups": ["Admins"],
    })
}

fn discovery(transport: &Arc<FakeTransport>) -> Discovery {
    Discovery::new(transport.clone())
}

/// A started flow writes the state row **and** asks for PKCE, and an absolute redirect
/// target is dropped rather than followed after a successful login.
#[test]
fn a_started_flow_writes_the_state_and_asks_for_pkce() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };

    let started = block_on(flow.start(Some("//evil.test"), NOW_MS)).expect("started");
    assert_eq!(store.saves.load(Ordering::SeqCst), 1);
    assert_eq!(store.len(), 1);
    assert_eq!(started.row.redirect_to, None, "an off-site target is dropped");
    assert_eq!(started.url.matches("code_challenge_method=S256").count(), 1);
    assert!(started.url.contains(&format!("state={}", started.state)));
    assert!(started.url.contains(&format!("nonce={}", started.row.nonce)));
    assert!(started.url.starts_with("https://idp.test/authorize?"));
    assert!(!started.url.contains("code_verifier"), "the verifier never leaves the server");

    let local = block_on(flow.start(Some("/console/keys"), NOW_MS)).expect("started");
    assert_eq!(local.row.redirect_to.as_deref(), Some("/console/keys"));
}

/// The state row is single-use: the second callback with the same state is refused, even
/// though the token it carries would still verify.
#[test]
fn a_callback_completes_once_and_never_twice() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };

    let started = block_on(flow.start(Some("/console"), NOW_MS)).expect("started");
    let token = sign_rs256(&claims_for(&started.row.nonce, "User@Example.COM"), KID);
    transport.set_token(json!({ "id_token": token, "access_token": "ignored" }));

    let completed = block_on(flow.complete("the-code", &started.state, NOW_MS)).expect("completed");
    assert_eq!(completed.identity.email, "user@example.com");
    assert_eq!(completed.identity.subject, "sub-1");
    assert_eq!(completed.identity.groups, vec!["admins"]);
    assert_eq!(completed.redirect_to.as_deref(), Some("/console"));
    // The code was exchanged with the stored verifier, not one from the browser.
    let form = transport.last_form();
    assert!(form.contains("grant_type=authorization_code"));
    assert!(form.contains(&format!("code_verifier={}", started.row.code_verifier)));
    assert_eq!(store.len(), 0, "the state row is deleted on use");

    assert_eq!(
        block_on(flow.complete("the-code", &started.state, NOW_MS)),
        Err(OidcError::InvalidState)
    );
}

/// An expired state is refused, and it is **still** consumed: a value that survived a
/// failed attempt is one an attacker can keep presenting.
#[test]
fn an_expired_state_is_refused_and_still_consumed() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };

    let started = block_on(flow.start(None, NOW_MS - STATE_TTL_MS - 1)).expect("started");
    assert_eq!(
        block_on(flow.complete("code", &started.state, NOW_MS)),
        Err(OidcError::ExpiredState)
    );
    assert_eq!(store.len(), 0, "consumed even though it failed");
    assert_eq!(OidcError::ExpiredState.status(), 400);
}

/// A refused exchange still consumes the state, and the failure is the provider's.
#[test]
fn a_failed_code_exchange_consumes_the_state_and_reports_the_provider() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };

    let started = block_on(flow.start(None, NOW_MS)).expect("started");
    // No id_token in the response: the provider ignored the `openid` scope.
    transport.set_token(json!({ "access_token": "only" }));
    assert_eq!(
        block_on(flow.complete("code", &started.state, NOW_MS)),
        Err(OidcError::NoIdToken)
    );
    assert_eq!(store.len(), 0, "consumed even though it failed");
}

/// The nonce ties the token to this flow: a token minted for another one is refused.
#[test]
fn a_token_for_another_flow_does_not_complete_this_one() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };

    let started = block_on(flow.start(None, NOW_MS)).expect("started");
    let stolen = sign_rs256(&claims_for("another-flow", "user@example.com"), KID);
    transport.set_token(json!({ "id_token": stolen }));
    assert_eq!(
        block_on(flow.complete("code", &started.state, NOW_MS)),
        Err(OidcError::InvalidNonce)
    );
    assert_eq!(store.len(), 0);
}

/// Two starts must not share a state or a nonce, or one flow's callback completes
/// another's.
#[test]
fn two_started_flows_are_independent() {
    let config = config();
    let transport = FakeTransport::new(json!({}));
    let discovery = discovery(&transport);
    let store = FakeStateStore::default();
    let flow = Flow { discovery: &discovery, store: &store, config: &config };
    let first = block_on(flow.start(None, NOW_MS)).expect("started");
    let second = block_on(flow.start(None, NOW_MS)).expect("started");
    assert_ne!(first.state, second.state);
    assert_ne!(first.row.nonce, second.row.nonce);
    assert_ne!(first.row.code_verifier, second.row.code_verifier);
    assert_eq!(store.len(), 2);
}
