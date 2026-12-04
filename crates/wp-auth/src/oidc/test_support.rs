//! Fixtures shared by the OIDC tests.
//!
//! One RSA key, one configuration and one id_token signer, defined once: the same key
//! material is used by the id_token checks, the discovery cache and the flow, and a
//! second copy of it is a second thing to keep valid. Everything here is offline —
//! `test_key.pem` is a fixed 2048-bit key committed beside `verify.rs`, because
//! generating one per test costs seconds in a debug build.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rsa::pkcs8::DecodePrivateKey;
use rsa::traits::PublicKeyParts as _;
use rsa::{Pkcs1v15Sign, RsaPrivateKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::OidcConfig;

/// The committed test key.
pub(crate) const TEST_RSA_PEM: &str = include_str!("verify/test_key.pem");

/// Base64url without padding, which is what every JWK component and JWS segment uses.
pub(crate) fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The fixed RSA key, parsed.
pub(crate) fn rsa_private() -> RsaPrivateKey {
    RsaPrivateKey::from_pkcs8_pem(TEST_RSA_PEM).expect("the fixture is a PKCS#8 RSA key")
}

/// A JWKS document publishing the fixture key under `kid`.
pub(crate) fn rsa_jwks(kid: &str) -> Value {
    let key = rsa_private();
    let modulus = b64(&key.n().to_bytes_be());
    let exponent = b64(&key.e().to_bytes_be());
    json!({ "keys": [{
        "kty": "RSA",
        "kid": kid,
        "alg": "RS256",
        "n": modulus,
        "e": exponent,
    }]})
}

/// An RS256 JWS over `claims`, with the fixture key.
pub(crate) fn sign_rs256(claims: &Value, kid: &str) -> String {
    let key = rsa_private();
    let header = b64(json!({ "alg": "RS256", "kid": kid, "typ": "JWT" }).to_string().as_bytes());
    let payload = b64(claims.to_string().as_bytes());
    let input = format!("{header}.{payload}");
    let digest = Sha256::digest(input.as_bytes());
    let signature = key
        .sign(Pkcs1v15Sign::new::<Sha256>(), &digest)
        .expect("sign");
    format!("{input}.{}", b64(&signature))
}

/// A configuration pointing at a fictional provider.
pub(crate) fn config() -> OidcConfig {
    OidcConfig {
        issuer: "https://idp.test".into(),
        client_id: "client-abc".into(),
        client_secret: Some("shh".into()),
        redirect_uri: super::DEFAULT_REDIRECT_URI.into(),
        scopes: super::DEFAULT_SCOPES.into(),
        button_label: super::DEFAULT_BUTTON_LABEL.into(),
        role_claim: super::DEFAULT_ROLE_CLAIM.into(),
        role_map: Default::default(),
        default_role: super::DEFAULT_ROLE.into(),
        auto_create: true,
        allowed_domains: Vec::new(),
        allowed_groups: Vec::new(),
    }
}
