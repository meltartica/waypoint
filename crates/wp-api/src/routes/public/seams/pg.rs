//! The SQL behind [`super`]'s seams: the users table, and the helpers the rest share.
//!
//! ## Rows travel as JSON on purpose
//!
//! `gateway_keys` has fifteen columns and `provider_configs` four; the routes return them to
//! a dashboard that renders them as-is. Declaring a struct per table here would create types
//! whose only job is to be serialised straight back, and every schema change would cost three
//! edits. `jsonb_build_object(...)::text` makes the statement itself the contract — the same
//! reason `wp-db` keeps its statements as `pub const`s: the compiler cannot see inside a SQL
//! string, so the string is what gets reviewed.
//!
//! ## `None` means "the read failed"
//!
//! Every read returns `None` on a database error, never an empty collection. That difference
//! decides behaviour: `/auth/setup` must not report `needsSetup: true` because Postgres
//! blinked, and `register` must not create a second first user for the same reason.
//!
//! ## One module per table
//!
//! Split at the 300-line budget along the table boundaries, which is also where the file would
//! have been split anyway: a statement belongs beside the type that runs it.

pub mod configs;
pub mod keys;
pub mod people;
pub mod sessions;
pub mod settings;
pub mod stub;

pub use configs::PgConfigs;
pub use keys::PgKeys;
pub use people::PgPeople;
pub use sessions::PgSessions;
pub use settings::PgSettings;

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;

use super::{NewUser, UserView, Users};

/// Server-local time, as every other writer in this workspace uses.
pub(crate) fn now() -> chrono::NaiveDateTime {
    chrono::Local::now().naive_local()
}

/// Run one statement that returns a single `jsonb` per row.
pub(crate) async fn json_rows(pool: &PgPool, sql: &str, binds: Vec<String>) -> Option<Vec<Value>> {
    let mut query = sqlx::query_scalar::<_, String>(sql);
    for value in binds {
        query = query.bind(value);
    }
    let rows = query.fetch_all(pool).await.ok()?;
    // A row that does not parse is dropped rather than failing the whole listing: one
    // unreadable row must not blank a page.
    Some(
        rows.into_iter()
            .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
            .collect(),
    )
}

/// Run one statement that returns one `jsonb`, or nothing.
pub(crate) async fn json_row(pool: &PgPool, sql: &str, binds: Vec<String>) -> Option<Value> {
    let mut query = sqlx::query_scalar::<_, String>(sql);
    for value in binds {
        query = query.bind(value);
    }
    let text = query.fetch_optional(pool).await.ok()??;
    serde_json::from_str(&text).ok()
}

/// Execute a text-bound statement, answering whether a row was affected.
pub(crate) async fn affected(pool: &PgPool, sql: &str, binds: Vec<String>) -> bool {
    let mut query = sqlx::query(sql);
    for value in binds {
        query = query.bind(value);
    }
    query.execute(pool).await.map(|done| done.rows_affected() > 0).unwrap_or(false)
}

/// A string field of a JSON projection, or the empty string.
pub(crate) fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// A string field of a patch, or the empty string.
pub(crate) fn str_field(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// A JSON field of a patch, serialised as text for a `::jsonb` bind.
pub(crate) fn json_field(value: &Value, key: &str) -> String {
    value.get(key).map(Value::to_string).unwrap_or_else(|| "null".to_owned())
}

/// A JSON field of a patch, or `None` when it is absent or null — the difference between
/// "leave the column alone" and "write null into it" (`AGENTS.md` §11 trap 11).
pub(crate) fn non_null(value: &Value, key: &str) -> Option<String> {
    value.get(key).filter(|field| !field.is_null()).map(Value::to_string)
}

/// The `users` projection, with the role **name** rather than its id.
pub const USER_JSON: &str = "\
jsonb_build_object(\
'id', u.id, 'email', u.email, 'name', u.name, \
'role', COALESCE(r.name, 'viewer'), \
'created_at', u.created_at, \
'password_hash', u.password_hash, \
'two_factor_enabled', u.two_factor_enabled, \
'two_factor_secret', u.two_factor_secret, \
'two_factor_backup_codes', COALESCE(u.two_factor_backup_codes, '[]'::jsonb))";

/// The production user directory.
#[derive(Clone)]
pub struct PgUsers {
    pool: PgPool,
}

impl PgUsers {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl Users for PgUsers {
    fn count(&self) -> BoxFuture<'_, Option<i64>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users")
                .fetch_one(&self.pool)
                .await
                .ok()
        })
    }

    fn find(&self, user_id: String) -> BoxFuture<'_, Option<UserView>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT {USER_JSON}::text FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1"
            );
            let value = json_row(&self.pool, &sql, vec![user_id]).await?;
            Some(view_of(&value))
        })
    }

    fn id_for_email(&self, email: String) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, String>("SELECT id FROM users WHERE email = $1")
                .bind(email)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten()
        })
    }

    fn create(&self, new: NewUser) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move {
            // The first user gets the seeded `admin` role, every later one `viewer`, because
            // registration is closed after the first account. `ensureSystemRoles` runs before
            // first-run registration (AGENTS.md §7), so the role exists.
            let role: Option<String> = sqlx::query_scalar(
                "SELECT id FROM roles WHERE name = CASE WHEN (SELECT COUNT(*) FROM users) = 0 \
                 THEN 'admin' ELSE 'viewer' END LIMIT 1",
            )
            .fetch_optional(&self.pool)
            .await
            .ok()
            .flatten();
            let Some(role_id) = role else {
                return Err("The seeded roles are missing; boot the instance once first.".to_owned());
            };
            let id = uuid::Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO users (id, email, name, password_hash, role_id, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $6)",
            )
            .bind(&id)
            .bind(new.email)
            .bind(new.name)
            .bind(new.password_hash)
            .bind(role_id)
            .bind(now())
            .execute(&self.pool)
            .await
            .map_err(|err| err.to_string())?;
            Ok(id)
        })
    }

    fn update_profile(
        &self,
        user_id: String,
        name: Option<String>,
        email: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if let Some(address) = &email {
                let taken: Option<String> =
                    sqlx::query_scalar("SELECT id FROM users WHERE email = $1 AND id <> $2")
                        .bind(address)
                        .bind(&user_id)
                        .fetch_optional(&self.pool)
                        .await
                        .ok()
                        .flatten();
                if taken.is_some() {
                    return Err("EMAIL_TAKEN".to_owned());
                }
            }
            sqlx::query(
                "UPDATE users SET name = COALESCE($2, name), email = COALESCE($3, email), \
                 updated_at = $4 WHERE id = $1",
            )
            .bind(&user_id)
            .bind(name)
            .bind(email)
            .bind(now())
            .execute(&self.pool)
            .await
            .map_err(|err| err.to_string())?;
            Ok(())
        })
    }

    fn set_password(&self, user_id: String, password_hash: String) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            sqlx::query("UPDATE users SET password_hash = $2, updated_at = $3 WHERE id = $1")
                .bind(&user_id)
                .bind(&password_hash)
                .bind(now())
                .execute(&self.pool)
                .await
                .map(|done| done.rows_affected() > 0)
                .unwrap_or(false)
        })
    }

    fn set_two_factor(
        &self,
        user_id: String,
        enabled: bool,
        secret: Option<String>,
        backup_codes: Option<Vec<String>>,
    ) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            // Disabling writes SQL `NULL` for both columns: a disabled account holding a
            // usable secret can be re-enabled by anyone who reads the column (AGENTS.md §7).
            sqlx::query(
                "UPDATE users SET two_factor_enabled = $2, two_factor_secret = $3, \
                 two_factor_backup_codes = $4::jsonb, updated_at = $5 WHERE id = $1",
            )
            .bind(&user_id)
            .bind(enabled)
            .bind(secret)
            .bind(backup_codes.map(|codes| serde_json::json!(codes).to_string()))
            .bind(now())
            .execute(&self.pool)
            .await
            .map(|done| done.rows_affected() > 0)
            .unwrap_or(false)
        })
    }
}

/// A [`UserView`] from the JSON projection.
fn view_of(value: &Value) -> UserView {
    UserView {
        id: text(value, "id"),
        email: text(value, "email"),
        name: value.get("name").and_then(Value::as_str).map(str::to_owned),
        role: text(value, "role"),
        created_at: text(value, "created_at"),
        password_hash: text(value, "password_hash"),
        two_factor_enabled: value
            .get("two_factor_enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        two_factor_has_secret: value
            .get("two_factor_secret")
            .and_then(Value::as_str)
            .is_some_and(|secret| !secret.is_empty()),
        two_factor_backup_codes: value
            .get("two_factor_backup_codes")
            .and_then(Value::as_array)
            .map(|codes| codes.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default(),
        two_factor_secret: value
            .get("two_factor_secret")
            .and_then(Value::as_str)
            .filter(|secret| !secret.is_empty())
            .map(str::to_owned),
    }
}
