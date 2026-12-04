//! Password hashing, and the one question that keeps being answered wrong.
//!
//! Ported from `isLocalPasswordHash` in `apps/api/src/services/auth.ts` and the
//! `POST /account/password` rule in `AGENTS.md` §7.
//!
//! ## Why the hash *prefix* is the test
//!
//! `users.password_hash` is **NOT NULL** and an SSO account stores
//! `sso:<random>` in it (see [`crate::oidc`]), because the column cannot hold the
//! absence of a password. That makes the obvious check — "is there a hash?" —
//! answer **yes for exactly the accounts that have no password**: an SSO user would
//! be shown a password form whose submissions can never succeed, and
//! `POST /account/password` would offer to add a second, unmanaged way into an
//! account the identity provider owns.
//!
//! So "has a password" is decided by the prefix, and it is decided in one function
//! so the two facts cannot drift apart.

use base64::Engine as _;
use rand::RngCore;

use wp_core::{hash_password as hash_with_core, verify_password as verify_with_core};

/// The prefix an SSO-only account's unusable placeholder carries.
///
/// `bcrypt::verify` treats any string that is not a bcrypt hash as "wrong
/// password", so a placeholder can never be matched by a submitted password. The
/// prefix is nevertheless the only truthful answer to "does this account have a
/// password", which is why it is a named constant rather than a literal at two
/// call sites.
pub const SSO_HASH_PREFIX: &str = "sso:";

/// How long the random tail of an SSO placeholder is, in bytes.
pub const SSO_PLACEHOLDER_BYTES: usize = 32;

/// Whether a password change revokes the account's other sessions.
///
/// **Deliberately `false`** (`AGENTS.md` §7: "A password change does **not** revoke
/// sessions"). The security argument for revoking is real but it is not this
/// product's decision: a password change is a routine act, and signing every device
/// out of a gateway the user is actively working in is a support burden that
/// teaches people to avoid changing their password. A session that must end has an
/// explicit "revoke" — see [`crate::session`].
///
/// The constant exists so the behaviour has a reader: a wiring crate asks this
/// function instead of writing `false` inline, where the next person would "fix" it.
pub const PASSWORD_CHANGE_REVOKES_SESSIONS: bool = false;

/// A password change must not sign the user's other devices out, and a build error is
/// a better guard than the test this replaced: a test asserting a constant against
/// itself can only fail if someone edits the test too.
const _: () = assert!(!PASSWORD_CHANGE_REVOKES_SESSIONS);

/// True when `hash` is a real local password digest.
///
/// See the module docs: the answer is the prefix, never null-ness, and an empty
/// column value counts as no password because no bcrypt comparison could match it.
#[must_use]
pub fn is_local_password_hash(hash: &str) -> bool {
    !hash.is_empty() && !hash.starts_with(SSO_HASH_PREFIX)
}

/// What a submitted password meant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordVerdict {
    /// The password matches the stored digest.
    Valid,
    /// It does not, or the stored value is not a digest at all.
    Invalid,
    /// The account has no password: it signs in through the identity provider.
    NotAPasswordAccount,
}

/// Compare a submitted password against the stored hash.
///
/// The `NotAPasswordAccount` variant exists so a caller can answer 400 with "this
/// account signs in with SSO" on the *account* page, where the user is already
/// authenticated and the disclosure costs nothing. On the **login** path the same
/// case must answer "invalid credentials" like any other failure, which is why
/// [`crate::login`] folds it back in rather than reporting it.
#[must_use]
pub fn verify_password(stored_hash: &str, plain: &str) -> PasswordVerdict {
    if !is_local_password_hash(stored_hash) {
        return PasswordVerdict::NotAPasswordAccount;
    }
    if verify_with_core(plain, stored_hash) {
        PasswordVerdict::Valid
    } else {
        PasswordVerdict::Invalid
    }
}

/// Hash a new password at [`BCRYPT_COST`] (12).
///
/// Cost 12 is load-bearing twice: it is what makes the login ordering matter (the
/// captcha runs first so unverified requests cannot spend this CPU) and it is
/// embedded in the hash, so raising the constant does not lock anyone out. The
/// ceiling on length is bcrypt's own read width, enforced by `wp-core`.
pub fn hash_password(plain: &str) -> Result<String, wp_core::GatewayError> {
    hash_with_core(plain)
}

/// The placeholder an SSO-only account stores in the NOT NULL column.
///
/// Unpredictable rather than a fixed `<sso>` marker: the column is a credential
/// column, and a constant would let a hand-written row be produced by anyone. It is
/// also self-describing, so a database dump shows which accounts have no password.
#[must_use]
pub fn sso_placeholder() -> String {
    let mut bytes = [0u8; SSO_PLACEHOLDER_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!(
        "{SSO_HASH_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The invariant, both halves: a real digest is a password and an
    /// `sso:<random>` placeholder is not, even though the column is NOT NULL and
    /// therefore "has a hash" in both cases.
    #[test]
    fn has_password_comes_from_the_hash_prefix_and_not_from_null_ness() {
        let digest = hash_password("correct horse battery").expect("hash");
        assert!(is_local_password_hash(&digest));
        assert_eq!(verify_password(&digest, "correct horse battery"), PasswordVerdict::Valid);

        let placeholder = sso_placeholder();
        assert!(placeholder.starts_with(SSO_HASH_PREFIX));
        assert!(!is_local_password_hash(&placeholder));
        // No password can match a placeholder, including the placeholder text.
        assert_eq!(verify_password(&placeholder, "anything"), PasswordVerdict::NotAPasswordAccount);
        assert_eq!(verify_password(&placeholder, &placeholder), PasswordVerdict::NotAPasswordAccount);
        // An empty column value is not a password either.
        assert!(!is_local_password_hash(""));
    }

    /// Cost 12 must actually be applied, and a wrong password must not verify —
    /// this is the check the whole login path depends on.
    #[test]
    fn a_stored_digest_is_bcrypt_at_cost_twelve() {
        let digest = hash_password("hunter2hunter2").expect("hash");
        assert_eq!(wp_core::BCRYPT_COST, 12);
        assert!(digest.starts_with("$2b$12$"), "cost not applied: {digest}");
        assert_eq!(verify_password(&digest, "hunter2hunter2"), PasswordVerdict::Valid);
        assert_eq!(verify_password(&digest, "hunter2hunter3"), PasswordVerdict::Invalid);
    }

    /// Two placeholders must differ: a constant would be a public credential value
    /// that a hand-written row could reproduce.
    #[test]
    fn a_placeholder_is_random_per_account() {
        assert_ne!(sso_placeholder(), sso_placeholder());
        let one = sso_placeholder();
        assert_eq!(one.len(), SSO_HASH_PREFIX.len() + 43);
    }
}
