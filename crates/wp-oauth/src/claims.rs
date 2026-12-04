//! The claims a Codex `id_token` carries, read without verifying it.
//!
//! This looks like a security shortcut and is not: the token arrives over TLS **directly from the
//! token endpoint** in response to a code this process minted with its own PKCE verifier, so it is
//! not a bearer token presented by a third party. There is no signature to check for the same
//! reason a client trusts the body of its own `POST /oauth/token` — the channel and the request are
//! the authentication. A token read from a header would be a different matter.
//!
//! Two claims matter and both live in non-obvious places:
//!
//! - `email`, for the account's display name;
//! - `https://api.openai.com/auth`.chatgpt_account_id, which has to travel back on every
//!   inference call as `chatgpt-account-id`. Without it a request fails authorisation even with a
//!   valid token, and the failure reads like an expired credential.
//!
//! A malformed token answers empty claims rather than an error: the account is still usable
//! without a display name (the route falls back to a fixed nickname), and losing the account
//! because its name was unreadable would be a worse trade.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::Value;

/// The namespaced claim holding the ChatGPT account id.
pub const CHATGPT_AUTH_CLAIM: &str = "https://api.openai.com/auth";

/// The account id, at the top level, when the provider sends it there instead.
pub const ACCOUNT_ID_CLAIM: &str = "chatgpt_account_id";

/// What a Codex token says about who signed in.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IdTokenClaims {
    /// The signed-in email, when the token carries one.
    pub email: Option<String>,
    /// The ChatGPT account (organisation) id.
    pub account_id: Option<String>,
}

impl IdTokenClaims {
    /// True when the token said nothing usable at all.
    pub fn is_empty(&self) -> bool {
        self.email.is_none() && self.account_id.is_none()
    }
}

/// Read the claims out of an `id_token`, or answer empty claims.
///
/// The token is three dot-separated base64url segments; only the middle one is read, and only its
/// JSON is interpreted. A token with two or five segments is treated as malformed, not as
/// something to guess at.
pub fn claims_from_id_token(id_token: &str) -> IdTokenClaims {
    let mut parts = id_token.split('.');
    let (Some(_header), Some(payload)) = (parts.next(), parts.next()) else {
        return IdTokenClaims::default();
    };
    if parts.next().is_none() {
        return IdTokenClaims::default();
    }
    let Some(bytes) = URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()
        .filter(|bytes| !bytes.is_empty())
    else {
        return IdTokenClaims::default();
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return IdTokenClaims::default();
    };
    claims_of(&value)
}

/// Read the same two claims out of an already-parsed payload.
///
/// Separated from the decoding so the claim paths are testable without minting a token, which
/// matters because the nested path is the part that has been wrong in every implementation.
pub fn claims_of(value: &Value) -> IdTokenClaims {
    let email = value
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .map(str::to_owned);
    let account_id = value
        .get(CHATGPT_AUTH_CLAIM)
        .and_then(|auth| auth.get(ACCOUNT_ID_CLAIM))
        .or_else(|| value.get(ACCOUNT_ID_CLAIM))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    IdTokenClaims { email, account_id }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Build a token whose payload is `payload` and whose signature is nonsense.
    ///
    /// The signature is never read, which is the point of this module: the token came from the
    /// token endpoint in answer to our own request.
    fn token(payload: &Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).expect("a payload"));
        format!("{header}.{body}.c2lnbmF0dXJl")
    }

    #[test]
    fn the_account_id_is_read_from_its_namespaced_claim() {
        let claims = claims_from_id_token(&token(&json!({
            "email": "dev@example.com",
            CHATGPT_AUTH_CLAIM: { "chatgpt_account_id": "acct_123", "chatgpt_plan_type": "plus" },
        })));
        assert_eq!(claims.email.as_deref(), Some("dev@example.com"));
        assert_eq!(claims.account_id.as_deref(), Some("acct_123"));
    }

    #[test]
    fn a_top_level_account_id_is_accepted_too() {
        let claims = claims_from_id_token(&token(&json!({ "chatgpt_account_id": "acct_9" })));
        assert_eq!(claims.account_id.as_deref(), Some("acct_9"));
        assert!(claims.email.is_none());
    }

    #[test]
    fn a_malformed_token_answers_no_claims_instead_of_failing() {
        for broken in ["", "only-one-part", "a..c", "a.!!!!.c", "a.bm90IGpzb24.c"] {
            let claims = claims_from_id_token(broken);
            assert!(claims.is_empty(), "{broken:?} yielded {claims:?}");
        }
    }

    #[test]
    fn an_empty_or_blank_claim_is_absent_rather_than_empty_text() {
        let claims = claims_from_id_token(&token(&json!({ "email": "   ", CHATGPT_AUTH_CLAIM: {} })));
        assert!(claims.is_empty(), "{claims:?}");
    }
}
