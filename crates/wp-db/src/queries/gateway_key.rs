//! Resolving a gateway key by digest: **one round trip**, grace window included.

use chrono::NaiveDateTime;
use sqlx::PgPool;

use crate::error::{Error, Result};
use crate::models::gateway_key::{is_sha256_hex, GatewayKeyRow};

/// The resolver statement.
///
/// One `SELECT`, and the rotation grace window is an `OR` inside it rather than a
/// second query. Trying the current digest first and the previous one on a miss would
/// double the cost of the common case — a valid current key — to serve the rare one,
/// and a rotation would add a round trip to every authenticated request.
///
/// `active = TRUE` is in SQL because an inactive key must not resolve even if its
/// digest matches. The **expiry** check is not: it also has to hold for callers that
/// load a key by id, and two copies of one predicate drift. [`usable_at`] is the
/// single definition.
pub const RESOLVE_SQL: &str = "\
SELECT id, user_id, name, key_prefix, key_hash, active, allowed_models, max_sessions, \
       rate_limits, budget, schedule, previous_key_prefix, previous_key_hash, \
       previous_key_expires_at, rotated_at, no_log, auto_resolve, config_manage, mcp_default, \
       allowed_connections, expires_at, last_used_at, created_at, updated_at \
  FROM gateway_keys \
 WHERE active = TRUE \
   AND (key_hash = $1 OR (previous_key_hash = $1 AND previous_key_expires_at > $2))";

/// A key that resolved, plus the attribution the request row needs.
#[derive(Debug, Clone)]
pub struct ResolvedKey {
    /// The row.
    pub key: GatewayKeyRow,
    /// True when the **retired** digest is the one that matched.
    pub used_previous: bool,
}

impl ResolvedKey {
    /// The display prefix to record on the request row.
    ///
    /// The **presented** credential's prefix, so a grace-window call is
    /// distinguishable from a current one — that distinction is the one signal an
    /// operator needs before closing the window.
    #[must_use]
    pub fn prefix(&self) -> String {
        if self.used_previous {
            self.key
                .previous_key_prefix
                .clone()
                .unwrap_or_else(|| self.key.key_prefix.clone())
        } else {
            self.key.key_prefix.clone()
        }
    }
}

/// True when `key` may be used at `now`.
///
/// The one expiry rule: no `expires_at` means never expires; a future one is usable;
/// the boundary is inclusive, so a key expiring exactly now still works for the
/// request that is already in flight.
#[must_use]
pub fn usable_at(key: &GatewayKeyRow, now: NaiveDateTime) -> bool {
    key.active && key.expires_at.is_none_or(|expires| expires >= now)
}

/// Reject anything that cannot be a stored digest before touching the database.
///
/// A caller reaches for the wrong field after logging `key_prefix`, and a 64-character
/// check turns that bug into a 401 instead of a full table scan on an index miss. It
/// also states, in code, that the column is a SHA-256 hex digest and not a bcrypt
/// hash — the stale schema comment notwithstanding.
pub fn validate_digest(presented: &str) -> Result<()> {
    if is_sha256_hex(presented) {
        Ok(())
    } else {
        Err(Error::InvalidValue {
            what: "gateway key digest (SHA-256, 64 lowercase hex characters)",
            value: format!("{} chars", presented.len()),
        })
    }
}

/// Resolve a presented digest to a key row.
///
/// Returns `Ok(None)` for "no such key, or it is not usable" — deliberately one
/// answer, because telling an unauthenticated caller apart "wrong key" from "revoked
/// key" is an oracle.
pub async fn resolve(
    pool: &PgPool,
    presented_digest: &str,
    now: NaiveDateTime,
) -> Result<Option<ResolvedKey>> {
    validate_digest(presented_digest)?;
    let row: Option<GatewayKeyRow> =
        sqlx::query_as(RESOLVE_SQL).bind(presented_digest).bind(now).fetch_optional(pool).await?;
    Ok(row.filter(|key| usable_at(key, now)).map(|key| ResolvedKey {
        used_previous: key.key_hash != presented_digest,
        key,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::gateway_key::{Budget, KeySchedule, RateLimit};
    use crate::types::{AllOrList, JsonColumn};

    fn key(hash: &str, expires_at: Option<NaiveDateTime>) -> GatewayKeyRow {
        GatewayKeyRow {
            id: "k1".into(),
            user_id: "u1".into(),
            name: "Production".into(),
            key_prefix: "sk_new".into(),
            key_hash: hash.into(),
            active: true,
            allowed_models: JsonColumn::value_of(AllOrList::All),
            max_sessions: 0,
            rate_limits: JsonColumn::<RateLimit>::absent(),
            budget: JsonColumn::<Budget>::absent(),
            schedule: JsonColumn::<KeySchedule>::absent(),
            previous_key_prefix: Some("sk_old".into()),
            previous_key_hash: Some("b".repeat(64)),
            previous_key_expires_at: None,
            rotated_at: None,
            no_log: false,
            auto_resolve: false,
            config_manage: false,
            mcp_default: false,
            allowed_connections: JsonColumn::value_of(AllOrList::All),
            expires_at,
            last_used_at: None,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// The hot path is ONE statement. Two would mean a rotation (or a miss) doubles
    /// the cost of every authenticated request.
    #[test]
    fn resolving_a_key_is_one_round_trip() {
        assert_eq!(RESOLVE_SQL.matches("SELECT").count(), 1);
        assert!(!RESOLVE_SQL.contains("UNION"), "a second statement is a second round trip");
        assert!(!RESOLVE_SQL.contains(';'), "one statement, not a script");
        assert!(RESOLVE_SQL.contains("FROM gateway_keys"));
    }

    /// The grace window must be in the same statement, matched by the previous digest
    /// with an absolute expiry — not a second generation, and not an unbounded accept.
    #[test]
    fn the_rotation_grace_window_is_part_of_the_same_statement() {
        assert!(RESOLVE_SQL.contains("key_hash = $1"));
        assert!(RESOLVE_SQL.contains("previous_key_hash = $1"));
        assert!(RESOLVE_SQL.contains("previous_key_expires_at > $2"));
        assert!(RESOLVE_SQL.contains("active = TRUE"));
    }

    /// A digest that cannot be a digest is refused before the query, so a prefix or a
    /// bcrypt string never reaches the database.
    #[test]
    fn a_value_that_cannot_be_a_digest_is_refused_before_the_query() {
        assert!(validate_digest(&"a".repeat(64)).is_ok());
        assert!(validate_digest("sk_abc123").is_err());
        assert!(validate_digest("$2b$12$KIXQJ0m9r0m3f9c1v2n8pO").is_err());
    }

    /// An inactive or expired key must not resolve, however well the digest matched.
    #[test]
    fn an_inactive_or_expired_key_does_not_resolve() {
        let now = crate::test_support::epoch();
        let mut row = key(&"a".repeat(64), None);
        assert!(usable_at(&row, now));
        row.active = false;
        assert!(!usable_at(&row, now));
        row.active = true;
        row.expires_at = Some(now - chrono::Duration::seconds(1));
        assert!(!usable_at(&row, now));
        row.expires_at = Some(now);
        assert!(usable_at(&row, now), "the boundary is inclusive");
    }

    /// A grace-window request is attributed to the retired prefix.
    #[test]
    fn a_previous_credential_reports_the_retired_prefix() {
        let row = key(&"a".repeat(64), None);
        let current = ResolvedKey { key: row.clone(), used_previous: false };
        let retired = ResolvedKey { key: row, used_previous: true };
        assert_eq!(current.prefix(), "sk_new");
        assert_eq!(retired.prefix(), "sk_old");
    }
}
