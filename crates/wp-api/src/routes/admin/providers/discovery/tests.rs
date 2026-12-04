//! What can be checked without a provider: the status a failure maps to.
//!
//! The routing itself needs a live catalogue, so it is verified against the stack rather
//! than here. The mapping is the part a client branches on, and it is pure.

use wp_adapters::discovery::DiscoveryError;

use super::*;

fn failed(status: Option<u16>) -> DiscoveryError {
    DiscoveryError::Failed {
        provider: ProviderName::Openai,
        status,
        detail: "quota".to_owned(),
    }
}

/// A provider that answered badly is `502`, because the gateway's own request was fine.
/// A provider that was never asked is `400`, because the instance is misconfigured.
#[test]
fn an_upstream_refusal_is_a_bad_gateway_and_a_local_gap_is_a_bad_request() {
    let refused = explain(failed(Some(403)));
    assert_eq!(refused.status(), 502);
    assert_eq!(refused.code(), "CREDENTIAL_REFUSED");
    assert!(refused.message().contains("403"), "the status belongs in the message");

    let unreachable = explain(failed(None));
    assert_eq!(unreachable.status(), 502);
    assert_eq!(unreachable.code(), "UPSTREAM_ERROR");

    let no_catalogue = explain(DiscoveryError::NoCatalogue {
        provider: ProviderName::OpencodeZen,
    });
    assert_eq!(no_catalogue.status(), 400);
    assert_eq!(no_catalogue.code(), "NO_CATALOGUE");

    let no_credential = explain(DiscoveryError::NoCredential {
        provider: ProviderName::Anthropic,
        need: "an API key",
    });
    assert_eq!(no_credential.status(), 400);
    assert_eq!(no_credential.code(), "NO_CREDENTIAL");
}

/// A 200 that is not JSON is a failure, not an empty listing: an empty list would be
/// written over a working one by the sync.
#[test]
fn an_unreadable_answer_is_never_an_empty_listing() {
    let err = explain(DiscoveryError::Failed {
        provider: ProviderName::Mistral,
        status: Some(200),
        detail: "the answer was not JSON".to_owned(),
    });
    assert_eq!(err.status(), 502);
    assert_eq!(err.code(), "UPSTREAM_ERROR");
}
