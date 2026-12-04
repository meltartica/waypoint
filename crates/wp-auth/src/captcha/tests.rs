//! The Cap gate, offline: the switch, the interpretation and the closed failure.

use super::*;
use crate::test_support::block_on;
use std::sync::atomic::{AtomicUsize, Ordering};

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let pairs: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    move |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

#[derive(Default)]
struct Spy {
    called: AtomicUsize,
    answer: Option<CaptchaOutcome>,
}

impl CaptchaVerifier for Spy {
    fn verify<'a>(&'a self, _token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async move {
            self.called.fetch_add(1, Ordering::SeqCst);
            self.answer.unwrap_or(CaptchaOutcome::Ok)
        })
    }
}

/// The switch: both keys or nothing. A half-configured captcha must not lock
/// anyone out.
#[test]
fn the_captcha_is_enabled_only_when_both_keys_are_set() {
    let both = CaptchaConfig::from_lookup(env(&[
        ("CAP_SITE_KEY", "site"),
        ("CAP_SECRET_KEY", "sk-secret"),
    ]))
    .expect("both keys");
    assert_eq!(both.endpoint, DEFAULT_ENDPOINT);
    assert_eq!(both.siteverify_url(), "http://cap:3000/site/siteverify");
    assert_eq!(both.widget_endpoint(), "/cap/site/");

    assert!(CaptchaConfig::from_lookup(env(&[("CAP_SITE_KEY", "site")])).is_none());
    assert!(CaptchaConfig::from_lookup(env(&[("CAP_SECRET_KEY", "sk")])).is_none());
    assert!(CaptchaConfig::from_lookup(env(&[])).is_none());
    assert!(CaptchaConfig::from_lookup(env(&[
        ("CAP_SITE_KEY", "  "),
        ("CAP_SECRET_KEY", "sk")
    ]))
    .is_none());

    let custom = CaptchaConfig::from_lookup(env(&[
        ("CAP_SITE_KEY", "site"),
        ("CAP_SECRET_KEY", "sk"),
        ("CAP_ENDPOINT", "http://cap.local:9000///"),
    ]))
    .expect("both keys");
    assert_eq!(custom.siteverify_url(), "http://cap.local:9000/site/siteverify");
}

/// The interpretation, including the deliberate part: a 200 without
/// `success: true` is an outage, not a refusal.
#[test]
fn a_200_without_success_is_unavailable_rather_than_invalid() {
    let ok = serde_json::json!({ "success": true });
    assert_eq!(interpret_siteverify(200, Some(&ok)), CaptchaOutcome::Ok);
    let no = serde_json::json!({ "success": false });
    assert_eq!(interpret_siteverify(200, Some(&no)), CaptchaOutcome::Unavailable);
    let other = serde_json::json!({ "status": "ok" });
    assert_eq!(interpret_siteverify(200, Some(&other)), CaptchaOutcome::Unavailable);
    assert_eq!(interpret_siteverify(200, None), CaptchaOutcome::Unavailable);
    for status in [400, 403, 404, 429] {
        assert_eq!(
            interpret_siteverify(status, Some(&no)),
            CaptchaOutcome::Invalid,
            "{status}"
        );
    }
    for status in [0, 302, 500, 502, 503] {
        assert_eq!(interpret_siteverify(status, None), CaptchaOutcome::Unavailable);
    }
}

/// The gate: a no-op without configuration, a required token with it, and **503**
/// when Cap cannot answer.
#[test]
fn an_unreachable_captcha_fails_closed_with_a_503() {
    let config = CaptchaConfig::from_lookup(env(&[
        ("CAP_SITE_KEY", "site"),
        ("CAP_SECRET_KEY", "sk"),
    ]))
    .expect("both keys");

    let spy = Spy::default();
    let gate_out = block_on(gate(None, None, &spy));
    assert_eq!(gate_out, CaptchaGate::Allow);
    assert_eq!(spy.called.load(Ordering::SeqCst), 0, "no captcha, no call");

    assert_eq!(
        block_on(gate(Some(&config), Some("   "), &spy)),
        CaptchaGate::Reject(CaptchaRejectionCode::Required)
    );
    assert_eq!(spy.called.load(Ordering::SeqCst), 0, "an empty token costs no call");

    let unavailable = Spy { called: AtomicUsize::new(0), answer: Some(CaptchaOutcome::Unavailable) };
    let gate_out = block_on(gate(Some(&config), Some("token"), &unavailable));
    assert_eq!(gate_out, CaptchaGate::Reject(CaptchaRejectionCode::Unavailable));
    assert_eq!(gate_out.status(), Some(503));
    assert!(!gate_out.is_allowed());
    assert_eq!(
        CaptchaRejectionCode::Unavailable.code(),
        "CAPTCHA_UNAVAILABLE"
    );
    assert_eq!(CaptchaRejectionCode::Failed.status(), 400);
    assert_eq!(CaptchaRejectionCode::Required.code(), "CAPTCHA_REQUIRED");
}

/// A verified token lets the request through.
#[test]
fn a_verified_token_passes_the_gate() {
    let config = CaptchaConfig {
        site_key: "site".into(),
        secret_key: "sk".into(),
        endpoint: DEFAULT_ENDPOINT.into(),
    };
    let spy = Spy::default();
    assert_eq!(block_on(gate(Some(&config), Some("token"), &spy)), CaptchaGate::Allow);
    assert_eq!(spy.called.load(Ordering::SeqCst), 1);
}
