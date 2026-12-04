//! `audit_logs`: who changed what, and how they reached the gateway.
//!
//! There is **no write or delete route** by design: a log an operator can edit is
//! not evidence. Three absences are as important as the columns:
//!
//! - **No credential values.** `changes` records that a secret field changed, never
//!   what it changed to. A key **prefix** is recorded; a key is not.
//! - **No authentication attempts.** A wrong key is a rejected request, not a change.
//! - **No generation traffic.** `requests` already records it.
//!
//! `actor_email` is denormalised and both actor columns are nullable so deleting a
//! user does not erase the history of what they did: an audit trail that disappears
//! with its subject is not an audit trail.
//!
//! `coarse` marks the guaranteed-but-unimportant entry the middleware writes for a
//! mutation no handler described. Distinguishing it is what makes a gap in the detail
//! visible instead of looking like a complete record.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// One row of `audit_logs`.
#[derive(Debug, Clone, FromRow)]
pub struct AuditLogRow {
    /// Row id.
    pub id: String,
    /// Who acted, when the actor is still known.
    pub actor_id: Option<String>,
    /// Who acted, denormalised so the trail survives the account.
    pub actor_email: Option<String>,
    /// `role` | `user` | `gateway_key` | `account` | `routing` | `budget` |
    /// `provider_config` | `webhook` | `mcp` | `request` (the coarse fallback).
    pub target_type: String,
    /// The target's id, when it had one.
    pub target_id: Option<String>,
    /// A human-readable name for the target at the time, so a deleted row still
    /// reads.
    pub target_label: Option<String>,
    /// `create` | `update` | `delete`, or the HTTP method for a coarse entry.
    pub action: String,
    /// Field-level diff, `{ field: { from, to } }`, with secrets redacted.
    pub changes: JsonColumn<serde_json::Value>,
    /// How the actor reached the API: `dashboard` or a key prefix like `sk_abc`.
    pub via: Option<String>,
    /// Client address.
    pub client_ip: Option<String>,
    /// True for the middleware's coarse entry.
    pub coarse: bool,
    /// When it happened.
    pub at: NaiveDateTime,
}

impl AuditLogRow {
    /// True when this row is the coarse fallback rather than a described change.
    #[must_use]
    pub const fn is_coarse(&self) -> bool {
        self.coarse
    }

    /// True when a diff was recorded.
    ///
    /// `changes` is SQL `NULL` for a **no-op update** — a write that changed nothing
    /// — and the UI must render that as "no change", not as "details missing". Both
    /// an absent and a JSON-null column mean the same thing here; unlike a budget,
    /// nothing is enforced from this column.
    #[must_use]
    pub fn has_changes(&self) -> bool {
        self.changes.value().is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(coarse: bool, changes: JsonColumn<serde_json::Value>) -> AuditLogRow {
        AuditLogRow {
            id: "a1".into(),
            actor_id: None,
            actor_email: Some("ops@example.test".into()),
            target_type: "gateway_key".into(),
            target_id: Some("k1".into()),
            target_label: Some("sk_abc".into()),
            action: "update".into(),
            changes,
            via: Some("sk_abc".into()),
            client_ip: None,
            coarse,
            at: crate::test_support::epoch(),
        }
    }

    /// A no-op update records no diff, and that must read as "no change" rather than
    /// as a missing entry.
    #[test]
    fn a_no_op_update_has_no_changes() {
        assert!(!entry(false, JsonColumn::absent()).has_changes());
        assert!(!entry(false, JsonColumn::json_null()).has_changes());
        assert!(entry(
            false,
            JsonColumn::value_of(serde_json::json!({"name": {"from": "a", "to": "b"}}))
        )
        .has_changes());
    }

    /// A coarse entry is marked, so a gap in the detail is visible.
    #[test]
    fn the_coarse_fallback_is_marked() {
        assert!(entry(true, JsonColumn::absent()).is_coarse());
        assert!(!entry(false, JsonColumn::absent()).is_coarse());
    }

    /// The actor survives as an email even with no id, which is what makes a deleted
    /// user's history readable.
    #[test]
    fn a_deleted_actor_still_names_itself_by_email() {
        let row = entry(false, JsonColumn::absent());
        assert_eq!(row.actor_id, None);
        assert_eq!(row.actor_email.as_deref(), Some("ops@example.test"));
    }
}
