//! What the fallback decides without a network: which failure is worth answering, and what
//! the operator is told when there is nothing to take.

use super::*;

/// The refusal that must not fall back.
///
/// A 401 means the credential is broken. Answering a catalogue fetched from models.dev after
/// it would report a green sync from an account that cannot serve a single request, and the
/// operator would find out at the first inference call instead of here.
#[test]
fn only_a_missing_endpoint_falls_back_and_a_refusal_does_not() {
    assert_eq!(Origin::Provider.as_str(), "provider");
    assert_eq!(Origin::ModelsDev.as_str(), "models.dev");

    let refused = explain(DiscoveryError::Failed {
        provider: ProviderName::OpencodeGo,
        status: Some(401),
        detail: "invalid key".to_owned(),
    });
    assert_eq!(refused.status(), 502, "a refused credential stays a failure");
    assert_eq!(refused.code(), "CREDENTIAL_REFUSED");

    let absent = explain(DiscoveryError::NoCatalogue {
        provider: ProviderName::OpencodeGo,
    });
    assert_eq!(absent.code(), "NO_CATALOGUE", "the one arm that may answer anyway");
}

/// The message has to name the id that decides whether anything can be taken, because that is
/// the half an operator can check on models.dev.
#[test]
fn a_provider_with_a_billing_id_is_told_which_id_was_empty() {
    let named = no_entry(ProviderName::OpencodeGo);
    assert!(named.contains("opencode-go"), "the billing id belongs in the message: {named}");
    assert!(named.contains("models.dev"), "{named}");

    let bare = no_entry(ProviderName::DeepseekWeb);
    assert!(
        bare.contains("no models.dev entry"),
        "a surface with no billing id says so instead of naming an id: {bare}"
    );
}
