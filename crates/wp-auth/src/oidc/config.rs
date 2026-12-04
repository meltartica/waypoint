//! The SSO configuration, resolved from the environment on every call.
//!
//! Ported from the `OidcConfig` / `oidcConfig()` pair in `apps/api/src/services/oidc.ts`.
//!
//! ## Disabled unless both identifiers are set
//!
//! `OIDC_ISSUER` **and** `OIDC_CLIENT_ID`, both non-blank, are the whole switch. There is
//! no half-configured state: an SSO button that renders and then fails when pressed is
//! worse than no button, so a missing identifier means "this instance has no SSO" rather
//! than an error.
//!
//! ## The defaults are choices, not accidents
//!
//! Auto-creation of unknown users is **on**, because the identity provider is the
//! authority on who exists on a self-hosted gateway, and the allowed-domain and
//! allowed-group lists are the way to narrow that. The default role is `viewer` and never
//! `admin`: an IdP that maps nobody must not hand out administration, and the first user
//! keeps the role they configured (see [`super::identity`]).
//!
//! A malformed `OIDC_ROLE_MAP` is ignored with a warning instead of disabling SSO: the
//! fallback role still works, while refusing every login would turn one bad JSON value
//! into an outage.

use std::collections::BTreeMap;

/// The registered callback when the operator does not override it.
pub const DEFAULT_REDIRECT_URI: &str = "http://localhost:3000/api/auth/oidc/callback";

/// The scopes asked for. `openid` is what makes an id_token appear at all.
pub const DEFAULT_SCOPES: &str = "openid email profile";

/// The button label when the operator does not override it.
pub const DEFAULT_BUTTON_LABEL: &str = "Sign in with SSO";

/// The claim carrying group membership.
pub const DEFAULT_ROLE_CLAIM: &str = "groups";

/// The role an unmapped identity gets.
pub const DEFAULT_ROLE: &str = "viewer";
/// The SSO configuration, resolved once per call from the environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OidcConfig {
    /// The issuer, with any trailing slash removed.
    pub issuer: String,
    /// Our client id at the provider. Also the expected `aud`.
    pub client_id: String,
    /// The client secret, when the provider wants `client_secret_basic`.
    pub client_secret: Option<String>,
    /// The registered callback URL.
    pub redirect_uri: String,
    /// Scopes for the authorization request.
    pub scopes: String,
    /// The label on the login button.
    pub button_label: String,
    /// Claim carrying groups.
    pub role_claim: String,
    /// Group value → gateway role name.
    pub role_map: BTreeMap<String, String>,
    /// Role for an unmapped identity.
    pub default_role: String,
    /// Whether an unknown email may get an account.
    pub auto_create: bool,
    /// If non-empty, only these email domains may sign in.
    pub allowed_domains: Vec<String>,
    /// If non-empty, the identity must hold one of these groups.
    pub allowed_groups: Vec<String>,
}

/// Read the configuration. `None` when SSO is not configured at all.
pub fn config_from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Option<OidcConfig> {
    let read = |name: &str| lookup(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    let issuer = read("OIDC_ISSUER")?;
    let client_id = read("OIDC_CLIENT_ID")?;
    let list = |name: &str| {
        read(name)
            .map(|value| {
                value
                    .split(',')
                    .map(|item| item.trim().to_lowercase())
                    .filter(|item| !item.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    };
    let role_map = read("OIDC_ROLE_MAP")
        .map(|raw| {
            // A malformed map is ignored rather than disabling SSO: the fallback role
            // still works, and silently refusing every login would be worse.
            serde_json::from_str::<BTreeMap<String, serde_json::Value>>(&raw)
                .map(|parsed| {
                    parsed
                        .into_iter()
                        .filter_map(|(group, role)| role.as_str().map(|r| (group.to_lowercase(), r.to_owned())))
                        .collect()
                })
                .unwrap_or_else(|_| {
                    tracing::warn!("OIDC_ROLE_MAP is not valid JSON; using the default role.");
                    BTreeMap::new()
                })
        })
        .unwrap_or_default();
    Some(OidcConfig {
        issuer: issuer.trim_end_matches('/').to_owned(),
        client_id,
        client_secret: read("OIDC_CLIENT_SECRET"),
        redirect_uri: read("OIDC_REDIRECT_URI").unwrap_or_else(|| DEFAULT_REDIRECT_URI.to_owned()),
        scopes: read("OIDC_SCOPES").unwrap_or_else(|| DEFAULT_SCOPES.to_owned()),
        button_label: read("OIDC_BUTTON_LABEL").unwrap_or_else(|| DEFAULT_BUTTON_LABEL.to_owned()),
        role_claim: read("OIDC_ROLE_CLAIM").unwrap_or_else(|| DEFAULT_ROLE_CLAIM.to_owned()),
        role_map,
        default_role: read("OIDC_DEFAULT_ROLE").unwrap_or_else(|| DEFAULT_ROLE.to_owned()),
        auto_create: read("OIDC_AUTO_CREATE").map(|v| !v.eq_ignore_ascii_case("false")).unwrap_or(true),
        allowed_domains: list("OIDC_ALLOWED_DOMAINS"),
        allowed_groups: list("OIDC_ALLOWED_GROUPS"),
    })
}
