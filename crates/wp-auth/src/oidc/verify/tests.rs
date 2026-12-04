//! The id_token checks, each one tied to the attack it stops.
//!
//! Everything here is offline. `test_key.pem` is a fixed 2048-bit RSA key committed
//! beside this file: generating one at test time costs seconds in a debug build, and a
//! test that is slow is a test people stop running. The P-256 key is derived from a
//! constant scalar for the same reason.

use super::*;
use crate::oidc::test_support::{b64, rsa_jwks, rsa_private};
use hmac::Mac as _;
use rsa::traits::PublicKeyParts as _;
use rsa::RsaPrivateKey;
use serde_json::json;

const NOW_MS: i64 = 1_700_000_000_000;
const NOW_SECONDS: i64 = NOW_MS / 1000;

fn good_claims() -> Value {
    json!({
        "iss": "https://idp.test",
        "aud": "client-abc",
        "azp": "client-abc",
        "sub": "sub-1",
        "email": "User@Example.COM",
        "name": "A User",
        "nonce": "nonce-xyz",
        "iat": NOW_SECONDS,
        "exp": NOW_SECONDS + 600,
    })
}

fn sign_rs256(key: &RsaPrivateKey, header: Value, claims: &Value) -> String {
    let header_b64 = b64(header.to_string().as_bytes());
    let payload_b64 = b64(claims.to_string().as_bytes());
    let input = format!("{header_b64}.{payload_b64}");
    let digest = Sha256::digest(input.as_bytes());
    let signature = key.sign(Pkcs1v15Sign::new::<Sha256>(), &digest).expect("sign");
    format!("{input}.{}", b64(&signature))
}

fn rs256(key: &RsaPrivateKey, claims: &Value) -> String {
    sign_rs256(key, json!({ "alg": "RS256", "kid": "rsa-1", "typ": "JWT" }), claims)
}

fn expected(algorithms: &[String]) -> Expected<'_> {
    Expected {
        issuer: "https://idp.test",
        client_id: "client-abc",
        nonce: "nonce-xyz",
        algorithms,
        now_ms: NOW_MS,
    }
}

fn no_algorithms() -> Vec<String> {
    Vec::new()
}

/// Every check passing must yield the identity, with the email normalised — it is the
/// account match key, so its case and surrounding space are not cosmetic.
#[test]
fn an_id_token_is_accepted_only_after_every_check_passes() {
    let key = rsa_private();
    let keys = parse_jwks(&rsa_jwks("rsa-1"));
    assert_eq!(keys.len(), 1);
    let token = rs256(&key, &good_claims());
    let claims = verify_id_token(&token, &keys, &expected(&no_algorithms())).expect("valid");
    assert_eq!(claims.subject, "sub-1");
    assert_eq!(claims.email, "user@example.com");
    assert_eq!(claims.name.as_deref(), Some("A User"));
    assert_eq!(claims.all.get("nonce").and_then(Value::as_str), Some("nonce-xyz"));
}

/// The allow-list is the check that kills both classic forgeries: `alg: none`, and the
/// RS256→HS256 substitution where the provider's **public** key is used as an HMAC
/// secret — a valid HMAC that must still be refused.
#[test]
fn the_algorithm_allow_list_rejects_none_and_the_rs256_to_hs256_substitution() {
    assert!(!algorithm_allowed("none"));
    assert!(!algorithm_allowed("HS256"));
    assert!(!algorithm_allowed("EdDSA"));
    assert!(!algorithm_allowed("RS25"));
    assert!(algorithm_allowed("RS256") && algorithm_allowed("PS256") && algorithm_allowed("ES256"));

    let key = rsa_private();
    let keys = parse_jwks(&rsa_jwks("rsa-1"));
    let claims = good_claims();

    // `alg: none`, with a signature segment so the refusal is the algorithm and not the
    // token's shape.
    let header = b64(json!({ "alg": "none" }).to_string().as_bytes());
    let payload = b64(claims.to_string().as_bytes());
    let unsigned = format!("{header}.{payload}.c2ln");
    assert!(verify_id_token(&unsigned, &keys, &expected(&no_algorithms())).is_err());

    // HS256 "signed" with the RSA modulus as the HMAC secret: the substitution attack,
    // computed correctly and refused for its algorithm.
    let header = b64(json!({ "alg": "HS256", "kid": "rsa-1" }).to_string().as_bytes());
    let input = format!("{header}.{payload}");
    let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(&key.n().to_bytes_be())
        .expect("any key length");
    mac.update(input.as_bytes());
    let forged = format!("{input}.{}", b64(&mac.finalize().into_bytes()));
    assert!(verify_id_token(&forged, &keys, &expected(&no_algorithms())).is_err());

    // An algorithm the provider does not advertise is refused even when it is allowed.
    let honest = rs256(&key, &good_claims());
    let advertised = vec!["ES256".to_owned()];
    assert!(verify_id_token(&honest, &keys, &expected(&advertised)).is_err());
}

/// `azp` and `aud`: a token issued to another application at the same provider must not
/// authenticate here.
#[test]
fn azp_is_checked_because_a_token_issued_to_another_app_would_work() {
    let key = rsa_private();
    let keys = parse_jwks(&rsa_jwks("rsa-1"));

    let mut other_app = good_claims();
    other_app["azp"] = json!("client-other");
    assert_eq!(
        verify_id_token(&rs256(&key, &other_app), &keys, &expected(&no_algorithms())),
        Err(OidcError::InvalidAzp)
    );

    let mut other_audience = good_claims();
    other_audience["aud"] = json!("client-other");
    assert!(verify_id_token(&rs256(&key, &other_audience), &keys, &expected(&no_algorithms())).is_err());

    // An array audience containing us is a normal RFC 7519 shape.
    let mut multiple = good_claims();
    multiple["aud"] = json!(["client-other", "client-abc"]);
    assert!(verify_id_token(&rs256(&key, &multiple), &keys, &expected(&no_algorithms())).is_ok());

    let mut wrong_issuer = good_claims();
    wrong_issuer["iss"] = json!("https://evil.test");
    assert!(verify_id_token(&rs256(&key, &wrong_issuer), &keys, &expected(&no_algorithms())).is_err());
}

/// The nonce ties the token to this authorization request. Without the check a captured
/// id_token works again for as long as it has not expired.
#[test]
fn the_stored_nonce_is_checked_or_a_captured_token_is_replayable() {
    let key = rsa_private();
    let keys = parse_jwks(&rsa_jwks("rsa-1"));

    let mut replayed = good_claims();
    replayed["nonce"] = json!("another-nonce");
    assert_eq!(
        verify_id_token(&rs256(&key, &replayed), &keys, &expected(&no_algorithms())),
        Err(OidcError::InvalidNonce)
    );
    // A shorter value must not match by prefix.
    replayed["nonce"] = json!("nonce-xy");
    assert_eq!(
        verify_id_token(&rs256(&key, &replayed), &keys, &expected(&no_algorithms())),
        Err(OidcError::InvalidNonce)
    );
    // A token with no nonce at all is refused too.
    replayed.as_object_mut().expect("object").remove("nonce");
    assert_eq!(
        verify_id_token(&rs256(&key, &replayed), &keys, &expected(&no_algorithms())),
        Err(OidcError::InvalidNonce)
    );
}

/// 60 seconds of clock skew, no more: an hour-old token is refused and a token five
/// seconds past its expiry is still accepted.
#[test]
fn the_clock_skew_window_is_sixty_seconds() {
    let key = rsa_private();
    let keys = parse_jwks(&rsa_jwks("rsa-1"));

    let mut just_expired = good_claims();
    just_expired["exp"] = json!(NOW_SECONDS - 30);
    assert!(verify_id_token(&rs256(&key, &just_expired), &keys, &expected(&no_algorithms())).is_ok());

    let mut long_expired = good_claims();
    long_expired["exp"] = json!(NOW_SECONDS - CLOCK_SKEW_SECONDS - 1);
    assert!(verify_id_token(&rs256(&key, &long_expired), &keys, &expected(&no_algorithms())).is_err());

    let mut not_yet = good_claims();
    not_yet["nbf"] = json!(NOW_SECONDS + CLOCK_SKEW_SECONDS + 1);
    assert!(verify_id_token(&rs256(&key, &not_yet), &keys, &expected(&no_algorithms())).is_err());

    let mut future = good_claims();
    future["iat"] = json!(NOW_SECONDS + CLOCK_SKEW_SECONDS + 1);
    assert!(verify_id_token(&rs256(&key, &future), &keys, &expected(&no_algorithms())).is_err());

    let mut no_expiry = good_claims();
    no_expiry.as_object_mut().expect("object").remove("exp");
    assert!(verify_id_token(&rs256(&key, &no_expiry), &keys, &expected(&no_algorithms())).is_err());
}

/// The key is the one the token names. A token naming a key the JWKS does not publish is
/// refused rather than retried against the others, which is what makes a provider's key
/// rotation visible instead of silently permissive.
#[test]
fn the_key_is_selected_by_kid_and_never_guessed() {
    let key = rsa_private();
    let mut two = rsa_jwks("rsa-1");
    let mut second = rsa_jwks("rsa-2");
    let extra = second["keys"][0].as_object_mut().expect("object").clone();
    two["keys"].as_array_mut().expect("array").push(Value::Object(extra));
    let keys = parse_jwks(&two);
    assert_eq!(keys.len(), 2);

    let token = rs256(&key, &good_claims());
    assert!(verify_id_token(&token, &keys, &expected(&no_algorithms())).is_ok());

    let unknown = sign_rs256(&key, json!({ "alg": "RS256", "kid": "rsa-9" }), &good_claims());
    assert_eq!(
        verify_id_token(&unknown, &keys, &expected(&no_algorithms())),
        Err(OidcError::InvalidIdToken("no JWKS key matches the token's kid"))
    );
}

/// ES256 works through `p256`, and an ES256 token presented to an RSA-only JWKS is
/// refused: the key families do not substitute for each other.
#[test]
fn an_es256_id_token_verifies_against_a_p256_jwk() {
    use p256::ecdsa::signature::Signer as _;
    let signing = p256::ecdsa::SigningKey::from_slice(&[7u8; 32]).expect("valid scalar");
    let point = signing.verifying_key().to_encoded_point(false);
    let doc = json!({ "keys": [{
        "kty": "EC", "crv": "P-256", "kid": "ec-1", "alg": "ES256",
        "x": b64(point.x().expect("x")), "y": b64(point.y().expect("y")),
    }]});
    let keys = parse_jwks(&doc);
    assert_eq!(keys.len(), 1);

    let header = b64(json!({ "alg": "ES256", "kid": "ec-1" }).to_string().as_bytes());
    let payload = b64(good_claims().to_string().as_bytes());
    let input = format!("{header}.{payload}");
    let signature: p256::ecdsa::Signature = signing.sign(input.as_bytes());
    let token = format!("{input}.{}", b64(&signature.to_bytes()));
    let claims = verify_id_token(&token, &keys, &expected(&no_algorithms())).expect("ES256 verifies");
    assert_eq!(claims.email, "user@example.com");

    // The same token against the RSA-only set finds no key it can use.
    let rsa_keys = parse_jwks(&rsa_jwks("rsa-1"));
    assert!(verify_id_token(&token, &rsa_keys, &expected(&no_algorithms())).is_err());
}

/// A key type this crate cannot verify is skipped, never trusted: `oct` is a shared
/// secret and `OKP` is EdDSA, and accepting either would mean signing with something
/// weaker than the allow-list promises.
#[test]
fn an_unsupported_key_type_is_skipped_rather_than_trusted() {
    let doc = json!({ "keys": [
        { "kty": "oct", "kid": "secret-1", "k": "c2VjcmV0" },
        { "kty": "OKP", "crv": "Ed25519", "kid": "ed-1", "x": "AAAA" },
        { "kty": "EC", "crv": "P-384", "kid": "p384-1", "x": "AAAA", "y": "AAAA" },
    ]});
    assert!(parse_jwks(&doc).is_empty());
    assert!(parse_jwks(&json!({ "no_keys": [] })).is_empty());
    // A token with no usable key is refused rather than unverified.
    let token = rs256(&rsa_private(), &good_claims());
    assert!(verify_id_token(&token, &[], &expected(&no_algorithms())).is_err());
}
