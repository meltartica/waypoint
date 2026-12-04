//! Who may have an account here, and which role they get.
//!
//! Ported from `resolveOidcRole` / `upsertOidcUser` in `apps/api/src/services/oidc.ts`.
//! This is the **policy** half of SSO: the protocol decided who the person is, and this
//! decides whether that identity may have an account and what it may do.
//!
//! ## The two safety rules, both about not locking the owner out
//!
//! - **The first user's role is never changed by SSO.** The owner set this gateway up
//!   with a password; an IdP that maps them to `viewer` must not demote them on their
//!   next login — there would be no way back in.
//! - **An existing account is matched by email only** and its password hash is left
//!   alone, so SSO and password login coexist for one person instead of creating a
//!   second account that looks like someone else.
//!
//! ## Only a role that exists is used
//!
//! A mapped role name that is not a row would be written to `roleId` and fail at the
//! foreign key — or, worse, be silently ignored depending on how the lookup is written.
//! The mapping is therefore resolved against the role list, and a miss falls through to
//! the configured default, which must exist or the login is refused with a 500 that
//! names the misconfiguration.

use serde_json::Value;

use super::verify::IdClaims;
use super::{OidcConfig, OidcError};
use crate::password::sso_placeholder;
use crate::roles::RoleFacts;

/// Who the provider says just signed in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// `sub`, or the email when the provider sends no subject.
    pub subject: String,
    /// The email, trimmed and lowercased.
    pub email: String,
    /// A display name, when the provider sends one.
    pub name: Option<String>,
    /// Whatever the configured role claim held, lowercased.
    pub groups: Vec<String>,
}

impl Identity {
    /// Read the identity out of a verified id_token.
    #[must_use]
    pub fn from_claims(role_claim: &str, claims: &IdClaims) -> Self {
        Self {
            subject: claims.subject.clone(),
            email: claims.email.clone(),
            name: claims.name.clone(),
            groups: claim_list(claims.all.get(role_claim)),
        }
    }
}

/// A claim that is either a list or one delimited string, lowercased.
///
/// Both shapes are real: `groups` is an array at most providers, a comma or
/// space-separated string at enough others that treating it as opaque would silently
/// deny everyone.
#[must_use]
pub fn claim_list(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(entries)) => entries
            .iter()
            .filter_map(Value::as_str)
            .map(|entry| entry.trim().to_lowercase())
            .filter(|entry| !entry.is_empty())
            .collect(),
        Some(Value::String(text)) => text
            .split([' ', ',', ';'])
            .map(|entry| entry.trim().to_lowercase())
            .filter(|entry| !entry.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

/// An existing account, as far as this decision needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingAccount {
    /// Row id.
    pub user_id: String,
    /// The role it currently holds.
    pub role_id: String,
    /// Whether this is the only account on the instance.
    pub only_user: bool,
}

/// What the login should do about the account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UserPlan {
    /// Adopt the account as it is: no role change, no password change.
    Keep {
        /// Row id.
        user_id: String,
    },
    /// Move the account to this role.
    Reassign {
        /// Row id.
        user_id: String,
        /// The role to move it to.
        role_id: String,
    },
    /// Create the account.
    Create {
        /// The email, which is the unique key.
        email: String,
        /// Display name.
        name: Option<String>,
        /// The `sso:<random>` placeholder: no password can ever match it.
        password_hash: String,
        /// The role it starts with.
        role_id: String,
    },
}

/// The policy, over the configuration and the roles that exist.
pub struct AccountPolicy<'a> {
    /// The SSO configuration.
    pub config: &'a OidcConfig,
    /// Every role row. A mapping to a name that is not here is skipped.
    pub roles: &'a [RoleFacts<'a>],
}

impl AccountPolicy<'_> {
    /// The role this identity gets, or why it may not sign in at all.
    ///
    /// The domain and group gates run first: an identity from an unlisted domain must
    /// not learn which role it would have been given.
    pub fn resolve_role(&self, identity: &Identity) -> Result<String, OidcError> {
        let domain = identity.email.rsplit_once('@').map(|(_, domain)| domain).unwrap_or("");
        if !self.config.allowed_domains.is_empty()
            && !self.config.allowed_domains.iter().any(|allowed| allowed == domain)
        {
            return Err(OidcError::Forbidden("This email domain is not allowed to sign in to this gateway."));
        }
        if !self.config.allowed_groups.is_empty()
            && !identity
                .groups
                .iter()
                .any(|group| self.config.allowed_groups.iter().any(|allowed| allowed == group))
        {
            return Err(OidcError::Forbidden(
                "Your account is not in a group that may sign in to this gateway.",
            ));
        }
        for group in &identity.groups {
            let Some(mapped) = self.config.role_map.get(group) else {
                continue;
            };
            if let Some(role) = self.roles.iter().find(|role| role.name == mapped) {
                return Ok(role.name.to_owned());
            }
            tracing::warn!(
                "OIDC_ROLE_MAP maps a group to role \"{mapped}\", which does not exist; falling back."
            );
        }
        if self.roles.iter().any(|role| role.name == self.config.default_role) {
            return Ok(self.config.default_role.clone());
        }
        Err(OidcError::MissingRole)
    }

    /// What to do about the account for this identity.
    pub fn plan(
        &self,
        identity: &Identity,
        role: &str,
        existing: Option<&ExistingAccount>,
    ) -> Result<UserPlan, OidcError> {
        let role_id = self
            .roles
            .iter()
            .find(|row| row.name == role)
            .map(|row| row.id.to_owned())
            .ok_or(OidcError::MissingRole)?;
        if let Some(account) = existing {
            // The owner keeps the role they configured until somebody changes it by
            // hand: an IdP that maps them to `viewer` must not demote them.
            if account.only_user || account.role_id == role_id {
                return Ok(UserPlan::Keep { user_id: account.user_id.clone() });
            }
            return Ok(UserPlan::Reassign {
                user_id: account.user_id.clone(),
                role_id,
            });
        }
        if !self.config.auto_create {
            return Err(OidcError::Forbidden(
                "No account exists for this email address, and automatic creation is turned off.",
            ));
        }
        Ok(UserPlan::Create {
            email: identity.email.clone(),
            name: identity.name.clone(),
            password_hash: sso_placeholder(),
            role_id,
        })
    }
}

#[cfg(test)]
mod tests;
