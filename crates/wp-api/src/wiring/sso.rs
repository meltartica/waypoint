//! The sign-in hand-off: `login_tickets` and the `users`/`roles` rows SSO provisions.
//!
//! Split from [`crate::wiring::oidc`] because the two answer different questions. That
//! file is the *protocol* — discovery, the state row, the sweep — and this one is the
//! *account*: the ticket a callback hands to a browser, and the row that identity lands
//! in. Both had to grow, and one file past the budget would have been the wrong place to
//! put the growth.
//!
//! ## The ticket's claim is a conditional update
//!
//! Reading the row and then writing `used_at` lets two simultaneous exchanges both read
//! "unused" and both succeed. `claim` is one statement that only wins while `used_at IS
//! NULL`, and a lost race answers `false` — which the caller treats exactly like an
//! expired ticket.
//!
//! ## An SSO account's password column is a placeholder, not a password
//!
//! `users.password_hash` is **NOT NULL**, so an SSO account stores
//! [`wp_auth::password::sso_placeholder`] — unpredictable, and recognized as "not a
//! password" by [`wp_auth::password::is_local_password_hash`]. That is what keeps
//! `POST /account/password` from offering a second, unmanaged way in.

use chrono::Utc;
use sqlx::PgPool;
use wp_auth::oidc::{
    LoginTicket, NewSsoUser, SsoDirectory, SsoUser, TicketSnapshot, TicketStore,
};
use wp_auth::BoxFuture;

/// One ticket by value.
pub const FIND_TICKET_SQL: &str = "\
SELECT id, ticket, user_id, \
       (EXTRACT(EPOCH FROM expires_at) * 1000)::BIGINT AS expires_at_ms, \
       (EXTRACT(EPOCH FROM used_at) * 1000)::BIGINT AS used_at_ms \
  FROM login_tickets WHERE ticket = $1";

/// The claim: one statement, and it only wins while `used_at` is still null.
pub const CLAIM_TICKET_SQL: &str =
    "UPDATE login_tickets SET used_at = now() WHERE id = $1 AND used_at IS NULL";

/// The write. The id is generated here because the column has no default.
pub const SAVE_TICKET_SQL: &str = "\
INSERT INTO login_tickets (id, ticket, user_id, expires_at) \
VALUES ($1, $2, $3, to_timestamp($4::BIGINT / 1000.0))";

/// The id of a role by name. Case-sensitive, as the unique column stores it.
pub const ROLE_ID_SQL: &str = "SELECT id FROM roles WHERE name = $1";

/// The account for an address, with the role it currently holds.
pub const FIND_SSO_USER_SQL: &str = "SELECT id, role_id FROM users WHERE email = $1";

/// A role move, stamped so an operator reading `updated_at` sees it.
pub const SET_ROLE_SQL: &str = "UPDATE users SET role_id = $2, updated_at = $3 WHERE id = $1";

/// A first-time SSO account.
pub const CREATE_SSO_USER_SQL: &str = "\
INSERT INTO users (id, email, name, password_hash, role_id, created_at, updated_at) \
VALUES ($1, $2, $3, $4, $5, $6, $6)";

/// `login_tickets`: the single-use hand-off of a server-minted session.
#[derive(Clone)]
pub struct PgTicketStore {
    pool: PgPool,
}

impl PgTicketStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl TicketStore for PgTicketStore {
    fn find<'a>(&'a self, ticket: &'a str) -> BoxFuture<'a, Option<TicketSnapshot>> {
        Box::pin(async move {
            let row: Option<(String, String, String, i64, Option<i64>)> =
                sqlx::query_as(FIND_TICKET_SQL).bind(ticket).fetch_optional(&self.pool).await.ok()?;
            row.map(|(id, ticket, user_id, expires_at_ms, used_at_ms)| TicketSnapshot {
                id,
                ticket,
                user_id,
                expires_at_ms,
                used_at_ms,
            })
        })
    }

    fn claim<'a>(&'a self, id: &'a str, _now_ms: i64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            // `now()` rather than the caller's clock: the row and the claim have to
            // agree about what time it is, and the database is the one place both
            // replicas read it from.
            match sqlx::query(CLAIM_TICKET_SQL).bind(id).execute(&self.pool).await {
                Ok(done) => done.rows_affected() == 1,
                Err(err) => {
                    tracing::warn!(%err, "could not claim a login ticket");
                    false
                }
            }
        })
    }

    fn save<'a>(&'a self, ticket: &'a LoginTicket) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let id = uuid::Uuid::new_v4().to_string();
            match sqlx::query(SAVE_TICKET_SQL)
                .bind(id)
                .bind(&ticket.ticket)
                .bind(&ticket.user_id)
                .bind(ticket.expires_at_ms)
                .execute(&self.pool)
                .await
            {
                Ok(_) => true,
                Err(err) => {
                    // The caller refuses the sign-in on `false`, so the log is the only
                    // place the cause survives.
                    tracing::warn!(%err, "could not write a login ticket");
                    false
                }
            }
        })
    }
}

/// `users` and `roles`, as SSO provisioning reads them.
#[derive(Clone)]
pub struct PgSsoDirectory {
    pool: PgPool,
}

impl PgSsoDirectory {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl SsoDirectory for PgSsoDirectory {
    fn role_id<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, String>(ROLE_ID_SQL)
                .bind(name)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten()
        })
    }

    fn user_count<'a>(&'a self) -> BoxFuture<'a, Option<i64>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users")
                .fetch_one(&self.pool)
                .await
                .ok()
        })
    }

    fn find_user<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<SsoUser>> {
        Box::pin(async move {
            let row: Option<(String, Option<String>)> = sqlx::query_as(FIND_SSO_USER_SQL)
                .bind(email)
                .fetch_optional(&self.pool)
                .await
                .ok()?;
            row.map(|(user_id, role_id)| SsoUser { user_id, role_id })
        })
    }

    fn set_role<'a>(&'a self, user_id: &'a str, role_id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Err(err) = sqlx::query(SET_ROLE_SQL)
                .bind(user_id)
                .bind(role_id)
                .bind(Utc::now().naive_utc())
                .execute(&self.pool)
                .await
            {
                // A role that did not move is not a failed sign-in: the person is who the
                // IdP said they are, and locking them out over a demotion that did not
                // happen would be the worse outcome.
                tracing::warn!(%err, %user_id, "could not move an SSO account to its role");
            }
        })
    }

    fn create_user<'a>(&'a self, new: &'a NewSsoUser) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let id = uuid::Uuid::new_v4().to_string();
            match sqlx::query(CREATE_SSO_USER_SQL)
                .bind(&id)
                .bind(&new.email)
                .bind(&new.name)
                .bind(&new.password_hash)
                .bind(&new.role_id)
                .bind(Utc::now().naive_utc())
                .execute(&self.pool)
                .await
            {
                Ok(_) => Some(id),
                Err(err) => {
                    tracing::warn!(%err, "could not create an SSO account");
                    None
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The claim is conditional on `used_at IS NULL`, which is what makes a ticket
    /// single-use under a race. Without the predicate two exchanges both succeed.
    #[test]
    fn a_ticket_claim_is_conditional_on_being_unused() {
        assert!(CLAIM_TICKET_SQL.contains("used_at IS NULL"));
        assert!(CLAIM_TICKET_SQL.trim_start().starts_with("UPDATE"));
        assert_eq!(FIND_TICKET_SQL.matches('$').count(), 1);
        assert_eq!(SAVE_TICKET_SQL.matches('$').count(), 4);
        assert!(SAVE_TICKET_SQL.contains("to_timestamp"));
    }

    /// Provisioning compares a role by its **id**, never by writing a name into a foreign
    /// key. A name that no longer exists would fail the insert, or be dropped, depending
    /// on the spelling — both leave a user in a state nobody chose.
    #[test]
    fn a_role_is_written_by_id_and_never_by_name() {
        assert!(ROLE_ID_SQL.contains("name = $1"));
        assert!(CREATE_SSO_USER_SQL.contains("role_id"));
        assert!(!CREATE_SSO_USER_SQL.contains("role_name"));
        assert!(SET_ROLE_SQL.contains("role_id = $2"));
        assert_eq!(FIND_SSO_USER_SQL.matches('$').count(), 1);
    }

    /// The password column is NOT NULL, so an SSO account stores a placeholder it can be
    /// recognized by. An empty string would read as a password hash that never matches,
    /// which hides "this account has no password" from every later check.
    #[test]
    fn an_sso_account_stores_a_recognizable_placeholder() {
        let placeholder = wp_auth::password::sso_placeholder();
        assert!(!wp_auth::password::is_local_password_hash(&placeholder));
        assert!(CREATE_SSO_USER_SQL.contains("password_hash"));
    }
}
