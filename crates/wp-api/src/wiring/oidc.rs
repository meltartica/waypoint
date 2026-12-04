//! The four OIDC seams: transport, state rows, login tickets, the sweep.
//!
//! Ported from `apps/api/src/services/{oidc,oidc-sweep}.ts`. `wp-auth` owns every
//! decision (PKCE, the algorithm allow-list, `azp`, the `nonce`, the redirect
//! sanitiser); this file owns four statements and one HTTP client.
//!
//! ## Both state tables are rows, not a map
//!
//! `AGENTS.md` §7: the authorization request and its callback can land on **different
//! replicas** behind a load balancer, so an in-memory map makes SSO fail
//! intermittently — the worst kind of outage to diagnose. `oidc_states` and
//! `login_tickets` are DB-backed for that reason, and the tables are swept because an
//! expired state that still exists is a value an attacker can keep presenting.
//!
//! ## `take` is a `DELETE … RETURNING`, not a read then a delete
//!
//! The state row is consumed **whatever happens next**: a replayed callback must not
//! get a second attempt, and a state that outlives a failed exchange is a value an
//! attacker can keep guessing against ([`wp_auth::oidc::Flow::complete`] says so). One
//! statement makes that impossible to forget.
//!
//! ## The ticket's claim is a conditional update
//!
//! Reading the row and then writing `used_at` lets two simultaneous exchanges both
//! read "unused" and both succeed. `claim` is one statement that only wins while
//! `used_at IS NULL`, and a lost race answers `false` — which the caller treats
//! exactly like an expired ticket.

use reqwest::Client;
use serde_json::Value;
use sqlx::PgPool;
use wp_auth::oidc::sweep::OidcSweeper;
use wp_auth::oidc::{NewState, OidcError, OidcStateStore, OidcTransport, StateSnapshot};
use wp_auth::BoxFuture;

/// How long one discovery or token-endpoint call may take.
pub const HTTP_TIMEOUT_MS: u64 = 10_000;

/// The state write. `expires_at` arrives as Unix milliseconds and is stored as the
/// column's own type, so a comparison in SQL never has to parse.
pub const SAVE_STATE_SQL: &str = "\
INSERT INTO oidc_states (id, state, code_verifier, nonce, redirect_to, expires_at) \
VALUES ($1, $2, $3, $4, $5, to_timestamp($6::BIGINT / 1000.0))";

/// The state read **and delete**, in one statement.
pub const TAKE_STATE_SQL: &str = "\
DELETE FROM oidc_states WHERE state = $1 \
RETURNING code_verifier, nonce, redirect_to, \
          (EXTRACT(EPOCH FROM expires_at) * 1000)::BIGINT AS expires_at_ms";

/// The sweep's policy, in the one place it is executed.
///
/// **Two constants, not one string with a semicolon.** sqlx's Postgres driver uses a
/// prepared statement, and a prepared statement carries exactly one command: the
/// two-statement version this started as failed at run time with
/// `cannot insert multiple commands into a prepared statement`, which no unit test could
/// have caught because the sweeper's own test uses a fake store. It was invisible until
/// the worker actually ran the loop.
pub const SWEEP_STATES_SQL: &str =
    "DELETE FROM oidc_states WHERE expires_at <= to_timestamp($1::BIGINT / 1000.0)";

/// The same rule for the login tickets, which have their own deadline.
pub const SWEEP_TICKETS_SQL: &str =
    "DELETE FROM login_tickets WHERE expires_at <= to_timestamp($1::BIGINT / 1000.0)";

/// The two outbound calls OIDC needs, over `reqwest` with `native-tls`.
///
/// Never `rustls`: it pulls `ring`, and `ring`'s build script cannot run here
/// (`docs/rust-porting-guide.md` §3).
#[derive(Clone)]
pub struct ReqwestOidcTransport {
    http: Client,
}

impl ReqwestOidcTransport {
    /// Build it with the documented deadline.
    pub fn new() -> Self {
        Self::with_timeout(HTTP_TIMEOUT_MS)
    }

    /// Build it with an explicit deadline, for a test or a slow IdP.
    pub fn with_timeout(timeout_ms: u64) -> Self {
        let http = Client::builder()
            .timeout(std::time::Duration::from_millis(timeout_ms))
            .build()
            .unwrap_or_default();
        Self { http }
    }
}

impl Default for ReqwestOidcTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl OidcTransport for ReqwestOidcTransport {
    fn get_json<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Value, OidcError>> {
        Box::pin(async move {
            let response = self
                .http
                .get(url)
                .header(reqwest::header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|_| OidcError::Transport)?;
            if !response.status().is_success() {
                // Distinct from `Transport`: something answered, and the body is not
                // echoed because it can quote the request.
                return Err(OidcError::Discovery("the endpoint answered with an error"));
            }
            response.json::<Value>().await.map_err(|_| OidcError::Discovery("not JSON"))
        })
    }

    fn post_form<'a>(
        &'a self,
        url: &'a str,
        form: &'a str,
        basic_auth: Option<(&'a str, &'a str)>,
    ) -> BoxFuture<'a, Result<Value, OidcError>> {
        Box::pin(async move {
            let mut request = self
                .http
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(reqwest::header::ACCEPT, "application/json")
                .body(form.to_owned());
            if let Some((user, password)) = basic_auth {
                request = request.basic_auth(user, Some(password));
            }
            let response = request.send().await.map_err(|_| OidcError::Transport)?;
            let status = response.status().as_u16();
            if !(200..300).contains(&status) {
                // The **status** only. The TS forwarded up to 200 characters of the
                // provider's body into the message, and that body can quote the code
                // being exchanged — which reaches a log and a response.
                return Err(OidcError::TokenExchange { status });
            }
            response
                .json::<Value>()
                .await
                .map_err(|_| OidcError::InvalidIdToken("the token endpoint answered non-JSON"))
        })
    }
}

/// `oidc_states`, DB-backed so a callback may land on another replica.
#[derive(Clone)]
pub struct PgOidcStateStore {
    pool: PgPool,
}

impl PgOidcStateStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl OidcStateStore for PgOidcStateStore {
    fn take<'a>(&'a self, state: &'a str) -> BoxFuture<'a, Option<StateSnapshot>> {
        Box::pin(async move {
            let row: Option<(String, String, Option<String>, i64)> = sqlx::query_as(TAKE_STATE_SQL)
                .bind(state)
                .fetch_optional(&self.pool)
                .await
                .ok()?;
            row.map(|(code_verifier, nonce, redirect_to, expires_at_ms)| StateSnapshot {
                code_verifier,
                nonce,
                redirect_to,
                expires_at_ms,
            })
        })
    }

    fn save<'a>(&'a self, row: &'a NewState) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let id = uuid::Uuid::new_v4().to_string();
            if let Err(err) = sqlx::query(SAVE_STATE_SQL)
                .bind(id)
                .bind(&row.state)
                .bind(&row.code_verifier)
                .bind(&row.nonce)
                .bind(&row.redirect_to)
                .bind(row.expires_at_ms)
                .execute(&self.pool)
                .await
            {
                // A state that could not be written means the callback will find
                // nothing and refuse. Logged, because the alternative is an SSO login
                // that fails with "invalid state" and no reason anywhere.
                tracing::warn!(%err, "could not write an OIDC state row");
            }
        })
    }
}

/// The sweep's two deletes.
#[derive(Clone)]
pub struct PgOidcSweeper {
    pool: PgPool,
}

impl PgOidcSweeper {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl OidcSweeper for PgOidcSweeper {
    fn sweep<'a>(&'a self, now_ms: i64) -> BoxFuture<'a, u64> {
        Box::pin(async move {
            // Sequential, and the counts are added rather than taken from the last one:
            // each statement reports its own rows, and a single total is what the log
            // line wants.
            let states = sweep_one(&self.pool, SWEEP_STATES_SQL, now_ms, "OIDC states").await;
            let tickets = sweep_one(&self.pool, SWEEP_TICKETS_SQL, now_ms, "login tickets").await;
            states + tickets
        })
    }
}

/// One delete, with the table named in the log line so a failure points at a statement.
async fn sweep_one(pool: &PgPool, sql: &str, now_ms: i64, what: &str) -> u64 {
    match sqlx::query(sql).bind(now_ms).execute(pool).await {
        Ok(done) => done.rows_affected(),
        Err(err) => {
            tracing::warn!(%err, table = what, "the OIDC sweep failed");
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every short-lived row must be removed by **its own deadline**, never by age of
    /// creation: a live state row must keep working whatever its age, or an in-flight
    /// login is broken by housekeeping.
    #[test]
    fn the_sweep_is_deadline_based_and_covers_both_tables() {
        assert!(SWEEP_STATES_SQL.contains("oidc_states"));
        assert!(SWEEP_TICKETS_SQL.contains("login_tickets"));
        for sql in [SWEEP_STATES_SQL, SWEEP_TICKETS_SQL] {
            assert!(sql.contains("expires_at <="));
            assert!(!sql.contains("created_at"), "age is not the policy");
            // One command per prepared statement. A semicolon here is a runtime error that
            // only a live database reports, which is exactly how the original reached
            // production.
            assert!(!sql.trim_end_matches(';').contains(';'), "one statement: {sql}");
        }
    }

    /// The state row is consumed in the same statement that reads it. A read then a
    /// delete would leave a window in which a replayed callback gets a second attempt.
    #[test]
    fn taking_a_state_consumes_it_in_one_statement() {
        assert!(TAKE_STATE_SQL.trim_start().starts_with("DELETE"));
        assert!(TAKE_STATE_SQL.contains("RETURNING"));
        assert!(!TAKE_STATE_SQL.to_ascii_uppercase().contains("UPDATE"));
        assert!(SAVE_STATE_SQL.contains("INSERT INTO oidc_states"));
    }

    /// A provider-side refusal keeps only the **status**. The TS forwarded up to 200
    /// characters of the token response into the message, and that response contains
    /// `code=` — which then reached the access log and the user's screen.
    #[test]
    fn a_token_exchange_failure_names_the_status_and_not_the_body() {
        let err = OidcError::TokenExchange { status: 400 };
        assert_eq!(err.status(), 401);
        assert_eq!(err.code(), "token_exchange_failed");
        assert!(!err.message().contains("code="));
        assert!(err.message().contains("400"));
        assert_eq!(HTTP_TIMEOUT_MS, 10_000);
    }
}