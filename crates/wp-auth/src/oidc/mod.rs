//! SSO via OpenID Connect: configuration, discovery, and the authorization-code
//! flow with PKCE.
//!
//! Ported from `apps/api/src/services/oidc.ts` and `AGENTS.md` §7's SSO paragraph,
//! which is the specification: "SSO/OIDC is off unless `OIDC_ISSUER` +
//! `OIDC_CLIENT_ID` are set (no button, `POST /auth/oidc/start` 404). Auth-code +
//! **PKCE even on a confidential client** (this gateway commonly sits behind a proxy
//! that logs URLs). The id_token is checked against JWKS by `kid` with the algorithm
//! allow-list `RS|PS|ES\d{3}` (this stops `alg: none` and the RS256->HS256
//! substitution), plus `iss`, `aud`, `azp`, `exp`/`iat`/`nbf` with 60s skew, and the
//! stored `nonce`; the discovered `issuer` must equal the configured one."
//!
//! ## Why PKCE on a confidential client
//!
//! A server-side client already holds a secret, so PKCE is not strictly required. It
//! is used anyway because it costs one random string and closes the window where an
//! intercepted `code` (a leaked redirect, a proxy log) can be exchanged by someone
//! else — and this gateway is often deployed behind exactly the kind of reverse proxy
//! that logs URLs.
//!
//! ## What is verified, and what each check is for
//!
//! Every item below is one real attack, and each has a test in [`verify`]:
//!
//! - **Signature**, against the issuer's JWKS by `kid`, allowing only the asymmetric
//!   algorithms a JWKS key advertises. That allow-list is what rejects `alg: none`
//!   and the RS256→HS256 substitution, where the public key is used as the HMAC
//!   secret.
//! - **`iss`** exactly matches the configured issuer — otherwise any OIDC provider on
//!   the internet could mint a token this gateway trusts.
//! - **`aud`** contains our client id, and **`azp`** is us when present — otherwise a
//!   token issued to a *different* application at the same provider would work here.
//! - **`exp`/`iat`/`nbf`** with a small clock skew.
//! - **`nonce`** matches the one stored for this authorization request, which is what
//!   stops a captured id_token being replayed.
//!
//! ## Configuration, and the safe defaults
//!
//! Disabled unless both variables are set: an SSO button that half works is worse than
//! no button. Auto-creation of unknown users is **on** for a self-hosted gateway (the
//! IdP is the authority on who exists) but can be turned off, and a configured
//! allowed-domain or allowed-group list gates it either way.

pub mod config;
pub mod discovery;
pub mod flow;
pub mod identity;
pub mod jwks;
pub mod pkce;
pub mod provision;
pub mod sweep;
pub mod ticket;
pub mod verify;

#[cfg(test)]
mod test_support;

pub use config::{
    config_from_lookup, OidcConfig, DEFAULT_BUTTON_LABEL, DEFAULT_REDIRECT_URI, DEFAULT_ROLE,
    DEFAULT_ROLE_CLAIM, DEFAULT_SCOPES,
};
pub use discovery::{Discovery, Metadata, OidcTransport};
pub use flow::{
    authorization_url, CompletedFlow, Flow, NewState, OidcStateStore, StartedFlow,
    StateSnapshot,
};
pub use identity::{AccountPolicy, ExistingAccount, Identity, UserPlan};
pub use jwks::{algorithm_allowed, parse_jwks, select_key, Jwk, PublicKey};
pub use provision::{
    resolve_role, upsert_user, NewSsoUser, Provisioned, SsoDirectory, SsoRefusal, SsoUser,
};
pub use ticket::{
    issue_login_ticket, redeem_login_ticket, LoginTicket, TicketSnapshot, TicketStore,
};
pub use verify::{verify_id_token, Expected, IdClaims};
/// Why an SSO login stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OidcError {
    /// `OIDC_ISSUER` and `OIDC_CLIENT_ID` are not both set: there is no SSO button.
    NotConfigured,
    /// The callback named a state row that does not exist (or was already used).
    InvalidState,
    /// The state row exists but has expired.
    ExpiredState,
    /// The discovery document could not be fetched or parsed.
    Discovery(&'static str),
    /// The discovered `issuer` differs from the configured one.
    IssuerMismatch,
    /// A required endpoint was missing from the discovery document.
    BadMetadata(&'static str),
    /// An outbound request failed at the transport level.
    Transport,
    /// The token endpoint refused the code.
    TokenExchange {
        /// The status it answered with.
        status: u16,
    },
    /// The provider ignored the `openid` scope.
    NoIdToken,
    /// The id_token failed a signature or claim check.
    InvalidIdToken(&'static str),
    /// `azp` names a different application.
    InvalidAzp,
    /// The stored nonce does not match the token's.
    InvalidNonce,
    /// The token carried no usable email address.
    NoEmail,
    /// The identity is not allowed on this instance.
    Forbidden(&'static str),
    /// A configured role does not exist, so the account cannot be created.
    MissingRole,
}

impl OidcError {
    /// The stable machine code, matching the TS `OidcError` codes where they exist.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "oidc_not_configured",
            Self::InvalidState => "invalid_state",
            Self::ExpiredState => "expired_state",
            Self::Discovery(_) | Self::Transport | Self::BadMetadata(_) => "oidc_unavailable",
            Self::IssuerMismatch => "issuer_mismatch",
            Self::TokenExchange { .. } => "token_exchange_failed",
            Self::NoIdToken => "no_id_token",
            Self::InvalidIdToken(_) => "invalid_id_token",
            Self::InvalidAzp => "invalid_azp",
            Self::InvalidNonce => "invalid_nonce",
            Self::NoEmail => "no_email",
            Self::Forbidden(_) => "not_allowed",
            Self::MissingRole => "missing_role",
        }
    }

    /// The status the router answers with.
    ///
    /// The provider-side failures are **502**, not 500: the identity provider failed to
    /// answer, and an operator reading a log needs to see that it is not this
    /// gateway's bug.
    #[must_use]
    pub const fn status(&self) -> u16 {
        match self {
            Self::NotConfigured => 404,
            Self::InvalidState | Self::ExpiredState => 400,
            Self::Discovery(_) | Self::BadMetadata(_) | Self::Transport | Self::IssuerMismatch => 502,
            Self::TokenExchange { .. }
            | Self::NoIdToken
            | Self::InvalidIdToken(_)
            | Self::InvalidAzp
            | Self::InvalidNonce => 401,
            Self::NoEmail | Self::Forbidden(_) => 403,
            Self::MissingRole => 500,
        }
    }

    /// A sentence safe to show a user and to log.
    ///
    /// The TypeScript forwarded up to 200 characters of the provider's token response
    /// into this message. That text can quote the code being exchanged, and an error
    /// message reaches logs and responses, so this port keeps the **status** and drops
    /// the body — the same redaction rule as `wp_core::error`.
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::NotConfigured => "SSO is not configured on this instance.".into(),
            Self::InvalidState => "This sign-in link is not valid. Start again.".into(),
            Self::ExpiredState => "This sign-in link has expired. Start again.".into(),
            Self::Discovery(what) => format!("The identity provider's discovery document is unusable: {what}."),
            Self::IssuerMismatch => "The identity provider's discovery document names a different issuer.".into(),
            Self::BadMetadata(field) => format!("The identity provider's discovery document has no {field}."),
            Self::Transport => "The identity provider could not be reached.".into(),
            Self::TokenExchange { status } => {
                format!("The identity provider refused the code ({status}).")
            }
            Self::NoIdToken => {
                "The identity provider returned no id_token. Check that the `openid` scope is granted.".into()
            }
            Self::InvalidIdToken(what) => format!("The id_token was rejected: {what}."),
            Self::InvalidAzp => "The id_token was issued to a different application.".into(),
            Self::InvalidNonce => "The id_token does not match this sign-in attempt.".into(),
            Self::NoEmail => "The identity provider returned no email address for this account.".into(),
            Self::Forbidden(reason) => (*reason).to_owned(),
            Self::MissingRole => "The configured SSO role does not exist on this gateway.".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// The switch: both variables or no button. Half configured is off, not a button
    /// that fails when pressed.
    #[test]
    fn sso_is_off_unless_both_the_issuer_and_the_client_id_are_set() {
        assert!(config_from_lookup(env(&[])).is_none());
        assert!(config_from_lookup(env(&[("OIDC_ISSUER", "https://idp.test")])).is_none());
        assert!(config_from_lookup(env(&[("OIDC_CLIENT_ID", "abc")])).is_none());

        let config = config_from_lookup(env(&[
            ("OIDC_ISSUER", "https://idp.test/"),
            ("OIDC_CLIENT_ID", "abc"),
            ("OIDC_ALLOWED_DOMAINS", "Example.COM, corp.test "),
            ("OIDC_ROLE_MAP", r#"{"Admins":"admin","bad":3}"#),
        ]))
        .expect("both set");
        assert_eq!(config.issuer, "https://idp.test");
        assert_eq!(config.redirect_uri, DEFAULT_REDIRECT_URI);
        assert_eq!(config.scopes, DEFAULT_SCOPES);
        assert_eq!(config.role_claim, DEFAULT_ROLE_CLAIM);
        assert_eq!(config.default_role, DEFAULT_ROLE);
        assert!(config.auto_create);
        assert_eq!(config.allowed_domains, vec!["example.com", "corp.test"]);
        // Only string values map; a numeric one is dropped rather than stringified.
        assert_eq!(config.role_map.len(), 1);
        assert_eq!(config.role_map.get("admins").map(String::as_str), Some("admin"));

        let off = config_from_lookup(env(&[
            ("OIDC_ISSUER", "https://idp.test"),
            ("OIDC_CLIENT_ID", "abc"),
            ("OIDC_AUTO_CREATE", "FALSE"),
            ("OIDC_ROLE_MAP", "not json"),
        ]))
        .expect("both set");
        assert!(!off.auto_create);
        assert!(off.role_map.is_empty(), "a malformed map falls back, it does not disable SSO");
    }

    /// Provider-side failures are 502 and never echo the provider's body, which can
    /// quote the code being exchanged.
    #[test]
    fn an_sso_error_reports_the_provider_status_and_not_its_body() {
        let refused = OidcError::TokenExchange { status: 400 };
        assert_eq!(refused.status(), 401);
        assert_eq!(refused.code(), "token_exchange_failed");
        assert!(refused.message().contains("400"));
        assert!(!refused.message().contains("code="));
        assert_eq!(OidcError::NotConfigured.status(), 404);
        assert_eq!(OidcError::Discovery("no jwks_uri").status(), 502);
        assert_eq!(OidcError::InvalidNonce.code(), "invalid_nonce");
        assert_eq!(OidcError::NoEmail.status(), 403);
    }
}
