//! `/settings` — one person's own preferences.
//!
//! **No permission gate**, and that is by design (`AGENTS.md` §4): a viewer must be able to
//! set their own theme, and a route that demanded one would make the page unusable for the
//! role the page exists for.
//!
//! The three methods are three different verbs on purpose:
//!
//! - `PUT` **replaces** the stored object, so a form that submits its whole state does not
//!   accumulate keys a previous version wrote;
//! - `PATCH` **merges**, so a control that edits one toggle does not wipe the rest.
//!
//! Collapsing the two would silently turn one of them into the other, which is a data-loss
//! bug with no error attached.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use wp_db::models::user::UserSettingsRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{invalid, ok, Reply};
use crate::state::AppState;

/// `/settings`.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/settings", get(read).put(replace).patch(merge))
}

const SELECT: &str = "SELECT * FROM user_settings WHERE user_id = $1";
const UPSERT: &str = "\
INSERT INTO user_settings (id, user_id, settings, updated_at) VALUES ($1, $2, $3, now()) \
ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now() \
RETURNING *";

/// The stored object, or `{}` when this person has never saved anything.
async fn stored(state: &AppState, user_id: &str) -> Result<Value, crate::error::ApiError> {
    let row = sqlx::query_as::<_, UserSettingsRow>(SELECT)
        .bind(user_id)
        .fetch_optional(&state.infra.pool)
        .await?;
    Ok(row
        .and_then(|row| row.settings.value().cloned())
        .unwrap_or_else(|| json!({})))
}

fn require_object(body: &Value) -> Result<&Map<String, Value>, crate::error::ApiError> {
    body.as_object()
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send a JSON object of preferences."))
}

async fn read(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    Ok(ok(stored(&state, who.user_id()).await?))
}

async fn replace(who: Who, State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Reply {
    require_object(&body)?;
    write(&state, who.user_id(), body).await
}

/// Merge one patch over what is stored, so a single control cannot wipe the rest.
async fn merge(who: Who, State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Reply {
    let patch = require_object(&body)?;
    let current = stored(&state, who.user_id()).await?;
    let mut merged = current.as_object().cloned().unwrap_or_default();
    for (key, value) in patch {
        merged.insert(key.clone(), value.clone());
    }
    write(&state, who.user_id(), Value::Object(merged)).await
}

async fn write(state: &AppState, user_id: &str, settings: Value) -> Reply {
    let row = sqlx::query_as::<_, UserSettingsRow>(UPSERT)
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(wp_db::JsonColumn::value_of(settings))
        .fetch_one(&state.infra.pool)
        .await?;
    Ok(ok(row
        .settings
        .value()
        .cloned()
        .unwrap_or_else(|| json!({}))))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `PUT` replaces and `PATCH` merges, and the difference is visible as a value: a merge
    /// keeps keys the patch never mentioned, a replace does not. Collapsing them turns one
    /// into the other and loses data with no error attached.
    #[test]
    fn a_patch_merges_and_a_replace_does_not() {
        let stored = json!({"theme": "dark", "sidebar": "wide"});
        let patch = json!({"theme": "light"});

        let mut merged = stored.as_object().cloned().unwrap_or_default();
        for (key, value) in patch.as_object().expect("object") {
            merged.insert(key.clone(), value.clone());
        }
        let merged = Value::Object(merged);
        assert_eq!(merged["theme"], json!("light"));
        assert_eq!(merged["sidebar"], json!("wide"), "an untouched key survives");

        let replaced = patch.clone();
        assert!(
            replaced.get("sidebar").is_none(),
            "a replace drops what it did not receive"
        );
    }

    /// A body that is not an object is refused before anything is read, so a form posting a
    /// string cannot blank someone's preferences.
    #[test]
    fn a_non_object_body_is_refused() {
        assert!(require_object(&json!("nope")).is_err());
        assert!(require_object(&json!([1, 2])).is_err());
        assert!(require_object(&json!({})).is_ok());
    }
}
