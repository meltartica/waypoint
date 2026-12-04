//! `AccountStore` over `users`, for the login path only.
//!
//! Two reads and one write, and the write is the interesting one: spending a backup
//! code is what makes it single-use. A read followed by an update would let two
//! simultaneous logins both spend the same code, so the delete-and-count is one
//! statement guarded on the code being present.
//!
//! ## The row is not the policy
//!
//! [`AccountSnapshot`] is a projection of five columns, not a `UserRow`. `wp-auth`
//! decides the login order (captcha → password → 2FA) and needs exactly these five
//! facts; handing it the whole row would invite a consumer to read `roleId` and turn
//! a credential check into an authorization one.
//!
//! ## `two_factor_backup_codes` is `JSONB`
//!
//! Read through [`JsonColumn`], which distinguishes "absent" from "JSON null" from
//! "a list". The middle state is real: `DbNull` and `JsonNull` were different values
//! in Prisma and clearing a column needed raw SQL (AGENTS.md §11 trap 11), so the
//! three-state type is what keeps a cleared code set from looking like a code set.

use sqlx::PgPool;
use wp_auth::login::{AccountSnapshot, AccountStore};
use wp_auth::BoxFuture;
use wp_db::JsonColumn;

/// The five columns the login decides with.
pub const FIND_SQL: &str = "\
SELECT id AS user_id, password_hash, two_factor_enabled, two_factor_secret, \
       two_factor_backup_codes \
  FROM users \
 WHERE email = $1";

/// Spend one recovery code. `RETURNING` the remaining list makes the spend and the
/// count one round trip, and `array_remove` is what makes the code single-use.
pub const SPEND_SQL: &str = "\
UPDATE users \
   SET two_factor_backup_codes = to_jsonb(array_remove(\
         ARRAY(SELECT jsonb_array_elements_text(two_factor_backup_codes)), $2)) \
 WHERE id = $1 \
   AND two_factor_backup_codes @> to_jsonb($2::text) \
RETURNING jsonb_array_length(two_factor_backup_codes) AS remaining";

#[derive(sqlx::FromRow)]
struct Row {
    user_id: String,
    password_hash: String,
    two_factor_enabled: bool,
    two_factor_secret: Option<String>,
    two_factor_backup_codes: JsonColumn<Vec<String>>,
}

/// The production account store.
#[derive(Clone)]
pub struct PgAccountStore {
    pool: PgPool,
}

impl PgAccountStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl AccountStore for PgAccountStore {
    fn find_by_email<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<AccountSnapshot>> {
        Box::pin(async move {
            let row: Option<Row> = sqlx::query_as(FIND_SQL)
                .bind(email)
                .fetch_optional(&self.pool)
                .await
                .ok()?;
            row.map(|row| AccountSnapshot {
                user_id: row.user_id,
                // The hash is the `sso:<random>` placeholder for an SSO account, and
                // `is_local_password_hash` is what decides that. Never null-tested.
                password_hash: row.password_hash,
                two_factor_enabled: row.two_factor_enabled,
                two_factor_secret: row.two_factor_secret,
                // An absent or JSON-null column is an empty set, not an error: an
                // account with 2FA on but no codes left still verifies a TOTP digit.
                backup_codes: row.two_factor_backup_codes.value().cloned().unwrap_or_default(),
            })
        })
    }

    fn spend_backup_code<'a>(
        &'a self,
        user_id: &'a str,
        submitted: &'a str,
    ) -> BoxFuture<'a, Option<usize>> {
        Box::pin(async move {
            // `None` unless this statement changed a row, which is what makes a
            // spent code un-replayable rather than merely unrecognised.
            sqlx::query_scalar::<_, i32>(SPEND_SQL)
                .bind(user_id)
                .bind(submitted)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten()
                .map(|remaining| remaining.max(0) as usize)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The spend is one conditional statement: a read-then-write would let two logins
    /// spend the same recovery code, which is exactly the property the feature exists
    /// for. The guard is the `@>` containment predicate, not a bare id filter.
    #[test]
    fn spending_a_backup_code_is_one_guarded_statement() {
        assert!(SPEND_SQL.contains("array_remove"), "the code must be removed");
        assert!(SPEND_SQL.contains("@>"), "the update only wins when the code is present");
        assert!(SPEND_SQL.contains("RETURNING"), "the remaining count comes back");
        assert_eq!(SPEND_SQL.matches("UPDATE users").count(), 1);
        assert!(!SPEND_SQL.to_ascii_uppercase().contains("SELECT *"));
    }

    /// The login projection is five columns and never the whole row: a consumer that
    /// can read `role_id` will eventually authorize from it.
    #[test]
    fn the_login_projection_is_five_columns() {
        for column in [
            "user_id",
            "password_hash",
            "two_factor_enabled",
            "two_factor_secret",
            "two_factor_backup_codes",
        ] {
            assert!(FIND_SQL.contains(column), "{column} is missing");
        }
        assert!(!FIND_SQL.contains("role_id"), "the login does not need the role");
        assert!(FIND_SQL.contains("email = $1"));
    }
}
