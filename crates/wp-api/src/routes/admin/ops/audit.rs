//! `/audit` — the trail, as a read and a facet list, and nothing else.
//!
//! ## No write and no delete route, by design
//!
//! A log an operator can edit through the API is not evidence. The coarse entries are written
//! by `middleware::audit`, registered once in front of every route; a handler that describes
//! its own change is passed by. That is why this file has two `get`s and no `post`.
//!
//! ## Never a credential value
//!
//! [`ai_key_prefix`] replaces anything credential-shaped with a **prefix**: eight characters
//! tell two keys apart in a list and are useless as a credential. The redaction runs here, on
//! the way out, because the alternative — trusting every writer of `changes` — is what leaves
//! one secret in the trail for a year.
//!
//! ## Keyset pagination, not offset
//!
//! The log only grows at the head, so an offset shifts under the reader between pages and a
//! row is read twice or skipped. The cursor is the last id, and `(at, id) DESC` is the order
//! the list renders.

use std::sync::Arc;

use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::{json, Value};
use wp_db::models::audit_log::AuditLogRow;

use crate::routes::admin::gate::SettingsManage;
use crate::routes::admin::respond::{iso, ok, ok_with, prefix_of, Reply};
use crate::state::AppState;

/// A **prefix** of anything credential-shaped, for the trail. Never a value.
pub(crate) fn ai_key_prefix(entry: &Value) -> Value {
    let mut out = entry.clone();
    if let Some(object) = out.as_object_mut() {
        for field in ["secret", "apiKey", "password", "token"] {
            if let Some(Value::String(raw)) = object.get(field) {
                object.insert(field.to_owned(), Value::String(prefix_of(raw, 8)));
            }
        }
    }
    out
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct AuditQuery {
    limit: Option<i64>,
    cursor: Option<String>,
    #[serde(rename = "targetType")]
    target_type: Option<String>,
    action: Option<String>,
    #[serde(rename = "actorId")]
    actor_id: Option<String>,
}

/// The trail, newest first.
pub(crate) async fn list(
    _: SettingsManage,
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuditQuery>,
) -> Reply {
    let limit = query.limit.unwrap_or(100).clamp(1, 200);
    let rows = sqlx::query_as::<_, AuditLogRow>(
        "SELECT * FROM audit_logs \
         WHERE ($1::text IS NULL OR target_type = $1) \
           AND ($2::text IS NULL OR action = $2) \
           AND ($3::text IS NULL OR actor_id = $3) \
           AND ($4::text IS NULL OR id < $4) \
         ORDER BY at DESC, id DESC LIMIT $5",
    )
    .bind(query.target_type)
    .bind(query.action)
    .bind(query.actor_id)
    .bind(query.cursor)
    .bind(limit + 1)
    .fetch_all(&state.infra.pool)
    .await?;
    let page: Vec<Value> = rows
        .iter()
        .take(limit as usize)
        .map(|row| {
            json!({
                "id": row.id,
                "actorId": row.actor_id,
                "actorEmail": row.actor_email,
                "targetType": row.target_type,
                "targetId": row.target_id,
                "targetLabel": row.target_label,
                "action": row.action,
                "changes": row.changes.value().map(ai_key_prefix),
                "via": row.via,
                "coarse": row.coarse,
                "at": iso(row.at),
            })
        })
        .collect();
    let next = (rows.len() > limit as usize).then(|| rows[limit as usize - 1].id.clone());
    Ok(ok_with(Value::Array(page), json!({ "nextCursor": next })))
}

/// The two lists the filter bar renders, and the reason they are one request: a facet list
/// per target type would be a query per keystroke.
pub(crate) async fn facets(_: SettingsManage, State(state): State<Arc<AppState>>) -> Reply {
    let targets = sqlx::query_as::<_, (String, i64)>(
        "SELECT target_type, count(*)::int8 FROM audit_logs GROUP BY target_type ORDER BY 2 DESC",
    )
    .fetch_all(&state.infra.pool)
    .await?;
    let actors = sqlx::query_as::<_, (String, i64)>(
        "SELECT actor_email, count(*)::int8 FROM audit_logs WHERE actor_email IS NOT NULL \
         GROUP BY actor_email ORDER BY 2 DESC",
    )
    .fetch_all(&state.infra.pool)
    .await?;
    Ok(ok(json!({
        "targetTypes": targets.iter().map(|(value, count)| json!({"value": value, "count": count})).collect::<Vec<Value>>(),
        "actors": actors.iter().map(|(value, count)| json!({"value": value, "count": count})).collect::<Vec<Value>>(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 11, audit half.** A credential in `changes` is recorded as a **prefix**, and
    /// a non-secret field beside it survives untouched: a redaction that removed the whole
    /// object would hide the change the entry exists to describe.
    #[test]
    fn an_audit_entry_records_a_key_prefix_only() {
        let entry = ai_key_prefix(&json!({"apiKey": "sk-live-abcdefghijkl", "name": "renamed"}));
        assert!(!entry.to_string().contains("sk-live-abcdefghijkl"));
        assert_eq!(entry["apiKey"], json!("sk-live-…"));
        assert_eq!(entry["name"], json!("renamed"));
        // A non-credential body is passed through, references and all.
        let plain = json!({"maxSessions": 3});
        assert_eq!(ai_key_prefix(&plain), plain);
    }
}
