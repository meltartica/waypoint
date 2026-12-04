//! The two identity stores: a gateway key by digest, and the grants for a user.
//!
//! Split from `key_policy.rs` at the 300-line budget, along the seam that exists: that
//! file decides **what a key may do**, this one **who the key is**.
//!
//! Both are one statement each, and both delegate: `wp-db` owns the digest validation,
//! the grace window and the `usable_at` rule, so a second copy of "is this key live"
//! cannot drift from the first.

use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_db::queries::gateway_key::ResolvedKey;
use wp_db::queries::permissions::RoleGrant;

use crate::middleware::protocol_auth::{GrantSource, KeySource};

/// The key read, by digest, with the grace window as one `OR` inside it.
pub const KEY_SQL: &str = "\
SELECT id, user_id, name, key_prefix, key_hash, active, allowed_models, max_sessions, \
       rate_limits, budget, schedule, previous_key_prefix, previous_key_hash, \
       previous_key_expires_at, rotated_at, no_log, auto_resolve, config_manage, \
       mcp_default, allowed_connections, expires_at, last_used_at, created_at, updated_at \
  FROM gateway_keys \
 WHERE active = TRUE \
   AND (key_hash = $1 OR (previous_key_hash = $1 AND previous_key_expires_at > $2))";

/// The role read: grants and tenant in one row.
pub const GRANT_SQL: &str = "\
SELECT r.name AS role, r.permissions AS permissions, u.tenant_id AS tenant_id \
  FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1";

/// `gateway_keys` by digest.
#[derive(Clone)]
pub struct PgKeySource {
    pool: PgPool,
}

impl PgKeySource {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl KeySource for PgKeySource {
    fn resolve<'a>(&'a self, presented_digest: &'a str) -> BoxFuture<'a, Option<ResolvedKey>> {
        Box::pin(async move {
            let now = chrono::Local::now().naive_local();
            // Delegates so the digest validation and the `usable_at` rule stay in one
            // place: two copies of "is this key live" drift.
            match wp_db::queries::gateway_key::resolve(&self.pool, presented_digest, now).await {
                Ok(resolved) => resolved,
                Err(err) => {
                    tracing::warn!(%err, "could not resolve a gateway key");
                    None
                }
            }
        })
    }
}

/// `users` + `roles`, one row.
#[derive(Clone)]
pub struct PgGrantSource {
    pool: PgPool,
}

impl PgGrantSource {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl GrantSource for PgGrantSource {
    fn grants<'a>(&'a self, user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
        Box::pin(async move {
            match wp_db::queries::permissions::resolve(&self.pool, user_id).await {
                Ok(grant) => grant,
                Err(err) => {
                    tracing::warn!(%err, "could not resolve a role");
                    None
                }
            }
        })
    }
}


#[cfg(test)]
mod tests {
    use super::*;


    /// The two statements are single-row reads with the grace window as an `OR`, so a
    /// rotation does not add a round trip to every authenticated request.
    #[test]
    fn both_reads_are_one_statement_each() {
        assert_eq!(KEY_SQL.matches("FROM gateway_keys").count(), 1);
        assert!(KEY_SQL.contains("previous_key_hash = $1"));
        assert!(KEY_SQL.contains("active = TRUE"));
        assert_eq!(GRANT_SQL.matches("JOIN roles").count(), 1, "one row, three decisions");
    }
}
