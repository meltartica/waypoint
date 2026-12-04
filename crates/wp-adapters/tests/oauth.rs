//! OAuth flow rules that are decidable offline: the device-flow poll, and PKCE.
//!
//! Moved out of the source files' `#[cfg(test)]` modules when `github_device.rs` crossed
//! the 300-line budget. The device flow's own trap is the point of the first test:
//! **GitHub answers the poll with HTTP 200 and an `error` field**, so the body decides.

use wp_adapters::oauth::{
    code_challenge, decide_poll, new_verifier, PollResult,
};

/// A pending authorization is not a transport failure: treating it as one aborts a flow
/// that is working perfectly.
#[test]
fn a_pending_authorization_is_not_a_transport_failure() {
    assert!(decide_poll(&serde_json::json!({"error": "authorization_pending"})).is_pending());
}

/// `slow_down` is also healthy, and it carries a new interval that has to be honoured or
/// the flow never completes.
#[test]
fn slow_down_is_pending_with_the_interval_github_asked_for() {
    assert_eq!(
        decide_poll(&serde_json::json!({"error": "slow_down", "interval": 12})),
        PollResult::Pending { interval: Some(12) }
    );
}

/// A completed poll reports the token, and the dead ends are dead ends.
#[test]
fn the_terminal_states_are_distinguishable() {
    match decide_poll(&serde_json::json!({"access_token": "gho_x", "token_type": "bearer"})) {
        PollResult::Complete(tokens) => assert_eq!(tokens.access_token, "gho_x"),
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        decide_poll(&serde_json::json!({"error": "expired_token"})),
        PollResult::Failed(_)
    ));
    assert!(matches!(
        decide_poll(&serde_json::json!({"error": "access_denied"})),
        PollResult::Failed(_)
    ));
    assert!(matches!(
        decide_poll(&serde_json::json!({"error_description": "weird"})),
        PollResult::Failed(_)
    ));
}

/// The verifier and challenge must be the RFC 7636 S256 pair: base64url, no padding, and
/// the challenge is the digest rather than the verifier itself.
#[test]
fn the_challenge_is_the_sha256_of_the_verifier() {
    // The RFC's own test vector.
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    assert_eq!(
        code_challenge(verifier),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
}

#[test]
fn a_fresh_verifier_is_long_enough_to_be_valid() {
    let verifier = new_verifier();
    assert!((43..=128).contains(&verifier.len()), "{}", verifier.len());
    assert!(!verifier.contains('='));
    assert_ne!(new_verifier(), verifier, "two verifiers must differ");
}
