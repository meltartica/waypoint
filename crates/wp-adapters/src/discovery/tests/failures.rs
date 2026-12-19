//! What a provider says when it will not answer, and why none of it may become an empty list.

use wp_types::ProviderName;

use super::*;
use crate::discovery::{is_discoverable, DiscoveryError};

/// A provider with no catalogue is refused before a request is built.
///
/// The assertion on `requests().len()` is the point: a request sent anyway reaches some
/// host that is not the provider's catalogue and answers a 401, which reads as a bad key.
#[test]
fn a_provider_without_a_catalogue_sends_nothing() {
    let harness = Harness::answering(200, "{}");
    let error = harness
        .fetch(ProviderName::DeepseekWeb, &account(ProviderName::DeepseekWeb))
        .expect_err("no catalogue");

    assert!(matches!(error, DiscoveryError::NoCatalogue { .. }), "{error:?}");
    assert_eq!(error.code(), "NO_CATALOGUE");
    assert_eq!(harness.transport.requests().len(), 0, "a request was sent to nowhere");
    assert!(!is_discoverable(&spec(ProviderName::DeepseekWeb)));
    assert!(is_discoverable(&spec(ProviderName::Openai)));
    assert!(
        is_discoverable(&spec(ProviderName::OpencodeZen)),
        "OpenCode Zen exposes its account-scoped /models to a bearer key"
    );
}

/// A missing key is refused locally, with the credential named.
#[test]
fn a_missing_key_is_refused_before_the_request() {
    let harness = Harness::answering(200, "{}");
    let mut empty = account(ProviderName::Openai);
    empty.api_key = None;
    let error = harness.fetch(ProviderName::Openai, &empty).expect_err("no credential");

    assert!(matches!(error, DiscoveryError::NoCredential { .. }), "{error:?}");
    assert_eq!(error.code(), "NO_CREDENTIAL");
    assert!(error.message().contains("an API key"), "{}", error.message());
    assert_eq!(harness.transport.requests().len(), 0);
}

/// A refused credential is quotable, truncated, and distinguishable from a server fault.
#[test]
fn an_http_failure_quotes_the_provider_and_names_the_status() {
    let long = "x".repeat(400);
    let harness = Harness::answering(401, &format!(r#"{{"error":{{"message":"{long}"}}}}"#));
    let error = harness.fetch(ProviderName::Openai, &account(ProviderName::Openai)).expect_err("refused");

    assert_eq!(error.code(), "CREDENTIAL_REFUSED");
    let message = error.message();
    assert!(message.starts_with("openai /models returned 401: "), "{message}");
    assert!(message.ends_with('…'), "the detail must be truncated, not embedded whole: {message}");
}

/// A transport failure is a failure, not an empty listing.
///
/// An empty list is the one answer the caller must never act on: writing it back is what made
/// a model list permanently empty (`AGENTS.md` §11 trap 5).
#[test]
fn a_transport_failure_is_not_an_empty_listing() {
    let harness = Harness::failing("connection reset");
    let error = harness.fetch(ProviderName::Openai, &account(ProviderName::Openai)).expect_err("failed");

    assert!(matches!(error, DiscoveryError::Failed { status: None, .. }), "{error:?}");
    assert_eq!(error.code(), "UPSTREAM_ERROR");
    assert!(error.message().contains("could not be read"), "{}", error.message());
}

/// Rows a provider itself marks unusable never reach the write-back.
#[test]
fn disabled_and_unservable_rows_are_dropped() {
    let body = r#"{"data":[
        {"id":"kept"},
        {"id":"opted-out","policy":{"state":"disabled"}},
        {"id":"hidden","visibility":"hide"},
        {"id":"not-in-api","supported_in_api":false},
        {"id":"embedding-only","capabilities":{"type":"embedding"}},
        {"id":"text-embedding-3","capabilities":{"type":"chat"}}
    ]}"#;
    let harness = Harness::answering(200, body);
    let found = harness.fetch(ProviderName::Openai, &account(ProviderName::Openai)).expect("a catalogue");

    assert_eq!(
        found.models,
        vec!["kept".to_owned(), "hidden".to_owned()],
        "hidden Codex rows are callable on free accounts; visibility is not entitlement"
    );
    assert!(found.latency_ms > 0, "the clock advanced, so the round trip has a duration");
}

/// A body that is not JSON is a named failure rather than a silent zero.
#[test]
fn a_non_json_answer_is_reported_as_such() {
    let harness = Harness::answering(200, "<html>a login page</html>");
    let error = harness.fetch(ProviderName::Openai, &account(ProviderName::Openai)).expect_err("not JSON");

    assert!(error.message().contains("the answer was not JSON"), "{}", error.message());
}
