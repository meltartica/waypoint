//! Identity: `users` and `user_settings`.
//!
//! `UserSettings` lives here rather than in `system_setting.rs` because the two
//! tables look alike and mean opposite things: `system_settings` is instance-wide
//! decisions keyed by name, `user_settings` is one person's preferences keyed by
//! user. AGENTS.md §8 calls `UserSettings` out by name as *not* the registry, and
//! putting the two rows in one module is how that distinction gets lost.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::models::gateway_key::{Budget, RateLimit};
use crate::types::JsonColumn;

/// One row of `users`.
///
/// Three fields carry a trap each:
///
/// - `password_hash` is **NOT NULL** and an SSO account stores `sso:<random>` in
///   it, so "has a hash" is true for exactly the accounts that have **no**
///   password. Whether a password is real is decided by the hash prefix, never by
///   null-ness (AGENTS.md §7), which is why the column is typed `String` and not
///   `Option<String>`: nothing here should invite a null check.
/// - `two_factor_secret` is a bearer credential. It is written when setup begins
///   and cleared when 2FA is disabled; clearing must write SQL `NULL`
///   ([`JsonColumn::Absent`]-style emptiness, not the JSON literal), or a disabled
///   account keeps a usable secret.
/// - `budget` and `rate_limits` are `Json?`, so they are [`JsonColumn`]: the
///   difference between SQL `NULL` and JSON `null` decides whether a cap applies.
#[derive(Debug, Clone, FromRow)]
pub struct UserRow {
    /// Row id (`cuid` in Prisma; minted in Rust here, see `migrations/README.md`).
    pub id: String,
    /// Display name. Optional.
    pub name: Option<String>,
    /// Login email. Unique, so it is also the SSO match key.
    pub email: String,
    /// Password digest, or the `sso:<random>` placeholder for an SSO account.
    pub password_hash: String,
    /// The role held. Permissions live on the role, never on the user.
    pub role_id: String,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC. Prisma maintained this on every update; a raw-SQL writer
    /// must set it explicitly (no column default, by design).
    pub updated_at: NaiveDateTime,
    /// This person's own spend cap, in addition to any per-key cap.
    pub budget: JsonColumn<Budget>,
    /// This person's request limit over a window.
    pub rate_limits: JsonColumn<RateLimit>,
    /// TOTP shared secret, base32, unpadded.
    pub two_factor_secret: Option<String>,
    /// Whether a code is required at sign-in. Only true after a code was accepted.
    pub two_factor_enabled: bool,
    /// Single-use recovery codes, as a JSON array of strings.
    pub two_factor_backup_codes: JsonColumn<Vec<String>>,
    /// Tenant pool, or `None` for an instance-level operator.
    pub tenant_id: Option<String>,
}

impl UserRow {
    /// True when this account has a password the user can actually use.
    ///
    /// Decided by the hash prefix, not by null-ness: SSO accounts carry
    /// `sso:<random>` in a NOT NULL column (AGENTS.md §7). A caller that instead
    /// checks "is there a hash" answers yes for exactly the accounts that cannot
    /// sign in with a password.
    #[must_use]
    pub fn has_local_password(&self) -> bool {
        !self.password_hash.starts_with("sso:")
    }
}

/// One row of `user_settings`.
///
/// `settings` is NOT NULL with a `'{}'` default, so a read never needs a
/// [`JsonColumn::Absent`] branch — but the JSON literal `null` is still legal in
/// the column, which is why [`JsonColumn::require`] exists rather than a plain
/// unwrap.
#[derive(Debug, Clone, FromRow)]
pub struct UserSettingsRow {
    /// Row id.
    pub id: String,
    /// Owner. Unique: one settings row per user.
    pub user_id: String,
    /// The preferences blob. Replaced by `PUT`, merged by `PATCH`.
    pub settings: JsonColumn<serde_json::Value>,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(password_hash: &str) -> UserRow {
        UserRow {
            id: "u1".into(),
            name: None,
            email: "a@b.c".into(),
            password_hash: password_hash.into(),
            role_id: "r1".into(),
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
            budget: JsonColumn::absent(),
            rate_limits: JsonColumn::absent(),
            two_factor_secret: None,
            two_factor_enabled: false,
            two_factor_backup_codes: JsonColumn::absent(),
            tenant_id: None,
        }
    }

    /// The `hasPassword` rule: an SSO placeholder occupies the NOT NULL column, so
    /// the prefix is the only truthful answer.
    #[test]
    fn an_sso_placeholder_is_not_a_local_password() {
        assert!(user("$2b$12$abcdefghijklmnopqrstuv").has_local_password());
        assert!(!user("sso:9f2c1d7e").has_local_password());
    }

    /// A cleared budget must be SQL `NULL`, and must not equal the JSON literal —
    /// that equality is what silently leaves a cap in force.
    #[test]
    fn a_cleared_budget_is_absent_and_not_json_null() {
        assert!(user("x").budget.is_absent());
        assert_ne!(
            JsonColumn::<Budget>::absent(),
            JsonColumn::<Budget>::json_null()
        );
    }
}
