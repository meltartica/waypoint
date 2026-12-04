//! The JWKS document: what a provider publishes, and which key a token names.
//!
//! Split out of `verify` because reading a key set is a different job from checking a
//! token against one. The security-relevant part is the allow-list at the top: this crate
//! verifies `RS*`, `PS*` and `ES*` only, so `alg: none` and the RS256→HS256 substitution
//! (signing with the provider's public key as an HMAC secret) are refused before any key
//! material is touched. A JWKS entry of a type this crate cannot verify (`oct`, `OKP`) is
//! **skipped**, never trusted, so a provider that publishes only one produces "no key
//! matches" rather than a weaker check.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rsa::RsaPublicKey;
use serde_json::Value;

use super::OidcError;


/// The asymmetric families an id_token may be signed with.
pub const ALGORITHM_PREFIXES: [&str; 3] = ["RS", "PS", "ES"];

/// Whether `alg` is one of the asymmetric algorithms a JWKS key can verify.
#[must_use]
pub fn algorithm_allowed(alg: &str) -> bool {
    alg.is_ascii()
        && alg.len() == 5
        && ALGORITHM_PREFIXES.contains(&&alg[..2])
        && alg[2..].bytes().all(|byte| byte.is_ascii_digit())
}

/// A signature key from a JWKS document.
#[derive(Clone)]
pub enum PublicKey {
    /// An RSA key, for `RS*` and `PS*`.
    Rsa(RsaPublicKey),
    /// A NIST P-256 key, for `ES256`.
    P256(Box<p256::ecdsa::VerifyingKey>),
}

/// One usable entry of a JWKS document.
#[derive(Clone)]
pub struct Jwk {
    /// The key id a token's header names.
    pub kid: Option<String>,
    /// The algorithm the provider says this key is for, when it says.
    pub alg: Option<String>,
    /// The key itself.
    pub key: PublicKey,
}

impl Jwk {
    /// Whether this key can verify `alg`.
    fn supports(&self, alg: &str) -> bool {
        matches!(
            (&self.key, alg),
            (PublicKey::Rsa(_), "RS256" | "PS256") | (PublicKey::P256(_), "ES256")
        )
    }
}

/// Read a JWKS document into the keys this crate can use.
///
/// Entries of an unsupported type are **skipped**, so a document that also publishes an
/// EdDSA key does not fail, and one that publishes only EdDSA produces no usable key
/// rather than a weaker check.
#[must_use]
pub fn parse_jwks(document: &Value) -> Vec<Jwk> {
    let Some(entries) = document.get("keys").and_then(Value::as_array) else {
        return Vec::new();
    };
    entries.iter().filter_map(parse_jwk).collect()
}

/// One JWKS entry, or `None` when it cannot be used.
fn parse_jwk(entry: &Value) -> Option<Jwk> {
    let kid = entry.get("kid").and_then(Value::as_str).map(str::to_owned);
    let alg = entry.get("alg").and_then(Value::as_str).map(str::to_owned);
    let component = |name: &str| {
        entry
            .get(name)
            .and_then(Value::as_str)
            .and_then(|value| URL_SAFE_NO_PAD.decode(value.trim_end_matches('=')).ok())
    };
    let key = match entry.get("kty").and_then(Value::as_str)? {
        "RSA" => {
            let modulus = rsa::BigUint::from_bytes_be(&component("n")?);
            let exponent = rsa::BigUint::from_bytes_be(&component("e")?);
            PublicKey::Rsa(RsaPublicKey::new(modulus, exponent).ok()?)
        }
        "EC" => {
            if entry.get("crv").and_then(Value::as_str) != Some("P-256") {
                return None;
            }
            let (x, y) = (component("x")?, component("y")?);
            let mut point = Vec::with_capacity(1 + x.len() + y.len());
            point.push(0x04);
            point.extend_from_slice(&x);
            point.extend_from_slice(&y);
            PublicKey::P256(Box::new(p256::ecdsa::VerifyingKey::from_sec1_bytes(&point).ok()?))
        }
        // `oct` is a symmetric secret and `OKP` is EdDSA; neither is accepted here.
        _ => return None,
    };
    Some(Jwk { kid, alg, key })
}

/// The key a token names, or that matches its algorithm when it names none.
pub fn select_key<'a>(keys: &'a [Jwk], kid: Option<&str>, alg: &str) -> Result<&'a Jwk, OidcError> {
    if let Some(kid) = kid {
        return keys
            .iter()
            .find(|key| key.kid.as_deref() == Some(kid))
            .filter(|key| key.supports(alg))
            .ok_or(OidcError::InvalidIdToken("no JWKS key matches the token's kid"));
    }
    keys.iter()
        .find(|key| key.supports(alg) && key.alg.as_deref().is_none_or(|named| named == alg))
        .ok_or(OidcError::InvalidIdToken("no JWKS key matches the token's algorithm"))
}

