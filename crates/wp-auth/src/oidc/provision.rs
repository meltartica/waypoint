//! Which role an SSO identity gets, and the account it lands in.
//!
//! Ported from `resolveOidcRole` / `upsertOidcUser` in `apps/api/src/services/oidc.ts`.
//!
//! ## Two rules exist so SSO cannot lock an operator out
//!
//! - **The first user's role is never changed by SSO.** The owner set this gateway up
//!   with a password; an IdP that maps them to `viewer` must not demote them on their
//!   next sign-in. The check is "is this the only user", not "is this an admin", because
//!   the first account is the one with no other way back in.
//! - **An existing account is matched by email and its password is left alone**, so SSO
//!   and password sign-in coexist for one person instead of creating a second account
//!   that looks like somebody else.
//!
//! ## A failed count is not a zero count
//!
//! [`SsoDirectory::user_count`] answers `None` when the read failed, and `None` means
//! **do not touch the role**. Reading it as zero would make a database hiccup the moment
//! that everyone looks like the first user, and the demotion this rule exists to prevent
//! would land on the owner.
//!
//! ## An unknown role name is refused, not written
//!
//! A group can map to a role that was deleted. Writing that name would either fail at the
//! foreign key or be silently dropped, depending on how the write is spelled; both leave
//! the user in a state nobody chose. So every mapped name is checked for existence first
//! and an unknown one is skipped with the fallback tried instead.

use crate::oidc::config::OidcConfig;
use crate::oidc::identity::Identity;
use crate::password::sso_placeholder;
use crate::BoxFuture;

/// One `users` row as provisioning needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SsoUser {
    /// Row id.
    pub user_id: String,
    /// The role the row currently holds, if any.
    pub role_id: Option<String>,
}

/// A row about to be written for a first-time SSO sign-in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSsoUser {
    /// The verified address, already lowercased by [`Identity`].
    pub email: String,
    /// The provider's display name, when it sent one.
    pub name: Option<String>,
    /// [`sso_placeholder`], which no password comparison can ever match.
    pub password_hash: String,
    /// The role the mapping chose.
    pub role_id: String,
}

/// What the sign-in resolved to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Provisioned {
    /// A brand-new account was created.
    Created {
        /// Its row id.
        user_id: String,
    },
    /// An account already existed for this address.
    Existing {
        /// Its row id.
        user_id: String,
    },
}

/// Why an SSO sign-in does not get an account.
///
/// Every variant carries text a person can read, because the callback has nowhere to put
/// a stack trace: it redirects to the sign-in page with one of these as the reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SsoRefusal {
    /// The address's domain is not on the allow list.
    DomainNotAllowed(String),
    /// No group the identity holds is on the allow list.
    GroupNotAllowed,
    /// The configured fallback role does not exist on this gateway.
    DefaultRoleMissing(String),
    /// No account exists and automatic creation is off.
    NoAccount,
    /// The database could not be reached or refused the write.
    Store(String),
}

impl SsoRefusal {
    /// A stable machine code, for the redirect's query string.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::DomainNotAllowed(_) => "domain_not_allowed",
            Self::GroupNotAllowed => "group_not_allowed",
            Self::DefaultRoleMissing(_) => "default_role_missing",
            Self::NoAccount => "no_account",
            Self::Store(_) => "sso_store_failed",
        }
    }

    /// The sentence shown on the sign-in page.
    #[must_use]
    pub fn reason(&self) -> String {
        match self {
            Self::DomainNotAllowed(domain) => {
                format!("The domain \"{domain}\" is not allowed to sign in to this gateway.")
            }
            Self::GroupNotAllowed => {
                "Your account is not in a group that may sign in to this gateway.".to_owned()
            }
            Self::DefaultRoleMissing(role) => {
                format!("The default SSO role \"{role}\" does not exist on this gateway.")
            }
            Self::NoAccount => {
                "No account exists for this email address, and automatic creation is turned off."
                    .to_owned()
            }
            // The database's own message, which carries no bound values.
            Self::Store(message) => message.clone(),
        }
    }
}

/// The `users` and `roles` operations SSO needs.
///
/// Separate from [`crate::login::AccountStore`] on purpose: that trait is a projection of
/// five credential columns, and `wiring/account_store.rs` says handing the login path a
/// `role_id` would invite a credential check to become an authorization one. Provisioning
/// is the opposite concern and reads exactly that column.
pub trait SsoDirectory: Send + Sync {
    /// The id of the role called `name`, when it exists.
    fn role_id<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Option<String>>;

    /// How many users exist. `None` when the read failed, which is **not** zero.
    fn user_count<'a>(&'a self) -> BoxFuture<'a, Option<i64>>;

    /// The account for an address, matched the way the unique column stores it.
    fn find_user<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<SsoUser>>;

    /// Move an existing account to another role.
    fn set_role<'a>(&'a self, user_id: &'a str, role_id: &'a str) -> BoxFuture<'a, ()>;

    /// Create the account, answering its row id. `None` when the write failed.
    fn create_user<'a>(&'a self, new: &'a NewSsoUser) -> BoxFuture<'a, Option<String>>;
}

/// The role this identity may have, or the reason it may not sign in at all.
///
/// The domain and group lists are checked first: they decide **whether** there is a
/// sign-in, and the role mapping only decides **what** it gets. Checking the role first
/// would answer "your group maps to nothing" to somebody who was not allowed in anyway.
pub async fn resolve_role(
    config: &OidcConfig,
    identity: &Identity,
    directory: &dyn SsoDirectory,
) -> Result<String, SsoRefusal> {
    let domain = identity.email.split('@').nth(1).unwrap_or_default();
    if !config.allowed_domains.is_empty()
        && !config.allowed_domains.iter().any(|allowed| allowed == domain)
    {
        return Err(SsoRefusal::DomainNotAllowed(domain.to_owned()));
    }
    if !config.allowed_groups.is_empty()
        && !identity
            .groups
            .iter()
            .any(|held| config.allowed_groups.iter().any(|allowed| allowed == held))
    {
        return Err(SsoRefusal::GroupNotAllowed);
    }

    // First mapped group that names a role that still exists. A mapping to a deleted
    // role is skipped rather than written, and rather than aborting the sign-in: the
    // operator's fallback is the answer they configured for exactly this case.
    for group in &identity.groups {
        let Some(mapped) = config.role_map.get(group) else {
            continue;
        };
        if directory.role_id(mapped).await.is_some() {
            return Ok(mapped.clone());
        }
        tracing::warn!(%group, %mapped, "an OIDC role mapping names a role that does not exist");
    }

    if directory.role_id(&config.default_role).await.is_some() {
        return Ok(config.default_role.clone());
    }
    Err(SsoRefusal::DefaultRoleMissing(config.default_role.clone()))
}

/// Find or create the account for a verified identity, moving it to `role`.
pub async fn upsert_user(
    config: &OidcConfig,
    identity: &Identity,
    role: &str,
    directory: &dyn SsoDirectory,
) -> Result<Provisioned, SsoRefusal> {
    if let Some(existing) = directory.find_user(&identity.email).await {
        // A count that failed is not a count of one, but it is not proof of a second
        // account either: this rule protects the owner from being demoted by an IdP, so a
        // role only moves when the read proved there is somebody else on the gateway.
        if matches!(directory.user_count().await, Some(count) if count > 1) {
            if let Some(target) = directory.role_id(role).await {
                if existing.role_id.as_deref() != Some(target.as_str()) {
                    directory.set_role(&existing.user_id, &target).await;
                }
            }
        }
        return Ok(Provisioned::Existing { user_id: existing.user_id });
    }

    if !config.auto_create {
        return Err(SsoRefusal::NoAccount);
    }
    let Some(role_id) = directory.role_id(role).await else {
        return Err(SsoRefusal::DefaultRoleMissing(role.to_owned()));
    };
    let new = NewSsoUser {
        email: identity.email.clone(),
        name: identity.name.clone(),
        password_hash: sso_placeholder(),
        role_id,
    };
    match directory.create_user(&new).await {
        Some(user_id) => Ok(Provisioned::Created { user_id }),
        None => Err(SsoRefusal::Store("The account could not be created.".to_owned())),
    }
}

#[cfg(test)]
mod tests;
