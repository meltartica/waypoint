//! `/settings/instance` — the registry, as a dashboard surface.
//!
//! Ported from `apps/api/src/routes/instance-settings.ts`. The registry is the contract:
//! the response lists every declared setting with its bound, its default and whether a
//! stored row is overriding it, so a newly declared setting appears without touching this
//! file.
//!
//! ## Bounds REJECT, they do not clamp (`AGENTS.md` §8)
//!
//! A silently capped value leaves the operator believing they set something else, so
//! `wp-admin::settings::update` refuses the whole patch and [`apply_patch`] answers 400 with
//! **per-field** faults. Nothing is written: `update` calls `SettingStore::upsert` only
//! after every value passed, so the store's buffer is empty on the rejected path and the
//! flush is never reached.
//!
//! ## A duration's bound is in milliseconds
//!
//! The unit validated, not the display unit. That mix-up declared a `720` maximum against a
//! `24h` default and made both session lifetimes unsettable; it is why the bound check lives
//! in `wp-admin` and this file only reports the outcome.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use wp_admin::settings::{definition, definitions, ValueSource};

use crate::error::ApiError;
use crate::routes::admin::gate::{SettingsManage, UsageView};
use crate::routes::admin::respond::{invalid, not_found, ok, Reply};
use crate::state::AppState;

/// `/settings/instance`.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/settings/instance", get(list).patch(update))
        .route("/settings/instance/{key}", axum::routing::delete(reset))
}

fn source_name(source: ValueSource) -> &'static str {
    match source {
        ValueSource::Database => "database",
        ValueSource::Default => "default",
    }
}

/// One resolved setting, with the bound the UI renders a field from.
fn setting_json(state: &AppState, key: &str) -> Option<Value> {
    let resolved = state.settings().get(key)?.clone();
    let declared = definition(key)?;
    Some(json!({
        "key": resolved.key,
        "value": resolved.value.to_json(),
        "source": source_name(resolved.source),
        "type": declared.kind.as_str(),
        "label": declared.label,
        "group": declared.group,
        "description": declared.description,
        "unit": declared.unit.map(|unit| unit.as_str()),
        "min": declared.min,
        "max": declared.max,
        "default": declared.default_value(state.admin.settings_env.as_ref()).to_json(),
    }))
}

async fn list(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    Ok(ok(json!({
        "settings": definitions()
            .iter()
            .filter_map(|entry| setting_json(&state, entry.key))
            .collect::<Vec<Value>>(),
    })))
}

/// Apply a patch, all-or-nothing.
///
/// `body` must be an object of keys to values. An unknown key is a fault like any other:
/// the registry is the contract, so a patch naming a setting this build does not know is a
/// patch against a different version, not something to ignore silently.
pub(crate) async fn apply_patch(
    state: &AppState,
    body: &Value,
) -> Result<Map<String, Value>, ApiError> {
    let patch = body
        .as_object()
        .filter(|object| !object.is_empty())
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send an object of setting keys to values."))?;

    let mut store = state
        .admin
        .setting_store
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    store.discard();
    if let Err(err) = wp_admin::settings::update(patch, &mut *store) {
        // A rejected patch writes nothing: the buffer is emptied rather than flushed.
        store.discard();
        if let wp_admin::Error::SettingsRejected(faults) = err {
            // The per-field messages are the point of a settings form: it must say WHICH
            // field is wrong and how. They travel in the message because the envelope's
            // error object has one message field, and a fault list beside it would be a
            // second shape for the same refusal.
            let detail = faults
                .into_iter()
                .map(|fault| format!("{} {}", fault.key, fault.message))
                .collect::<Vec<String>>()
                .join("; ");
            return Err(invalid(
                "VALIDATION_ERROR",
                format!("Some settings were rejected: {detail}"),
            ));
        }
        return Err(invalid("VALIDATION_ERROR", err.to_string()));
    }
    Ok(patch.clone())
}

/// Read every stored row, so the snapshot can be reloaded after a write.
pub(crate) const LOAD_SQL: &str = "SELECT key, value, updated_at FROM system_settings";

/// Write the buffered settings, one transaction, all-or-nothing.
///
/// `PgSettingStore::flush` is `async` over `&mut self`, so calling it while holding the
/// store's `std::sync::Mutex` guard makes the handler's future `!Send` — and axum refuses to
/// serve a `!Send` handler at all, so every `PATCH /settings/instance` answered 500 while the
/// code looked correct. The buffer is copied out, the guard dropped, and the rows written
/// here; the buffer is only emptied once the transaction committed, so a failed write leaves
/// the accepted patch exactly where `flush` would have left it.
async fn write_pending(
    state: &AppState,
    pending: &[(String, wp_admin::settings::SettingValue)],
) -> Result<(), ApiError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut tx = state.infra.pool.begin().await?;
    for (key, value) in pending {
        sqlx::query(crate::wiring::setting_store::UPSERT_SQL)
            .bind(key)
            .bind(wp_db::JsonColumn::value_of(value.to_json()))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn update(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    apply_patch(&state, &body).await?;
    // Copied out under the lock, written after it is released. See `write_pending`.
    let pending: Vec<(String, wp_admin::settings::SettingValue)> = {
        let store = state
            .admin
            .setting_store
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        store.pending().to_vec()
    };
    write_pending(&state, &pending).await?;
    state
        .admin
        .setting_store
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .discard();
    // The snapshot is refreshed by the writer, not by the reader: `AGENTS.md` §8's "refreshed
    // at boot, on write, and every 5 min" is one refresh point.
    let rows = sqlx::query_as::<_, wp_db::models::system_setting::SystemSettingRow>(LOAD_SQL)
        .fetch_all(&state.infra.pool)
        .await?;
    state
        .admin
        .settings
        .write()
        .unwrap_or_else(|poison| poison.into_inner())
        .load(&rows, state.admin.settings_env.as_ref());
    Ok(who.acted(ok(json!({
        "settings": definitions()
            .iter()
            .filter_map(|entry| setting_json(&state, entry.key))
            .collect::<Vec<Value>>(),
    }))))
}

async fn reset(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Reply {
    if definition(&key).is_none() {
        return Err(not_found(&format!("There is no setting called \"{key}\"")));
    }
    sqlx::query("DELETE FROM system_settings WHERE key = $1")
        .bind(&key)
        .execute(&state.infra.pool)
        .await?;
    let rows = sqlx::query_as::<_, wp_db::models::system_setting::SystemSettingRow>(LOAD_SQL)
        .fetch_all(&state.infra.pool)
        .await?;
    state
        .admin
        .settings
        .write()
        .unwrap_or_else(|poison| poison.into_inner())
        .load(&rows, state.admin.settings_env.as_ref());
    Ok(who.acted(ok(setting_json(&state, &key).unwrap_or(Value::Null))))
}

/// The resolved value as a number, for tests and for `system`'s capability report.
#[cfg(test)]
pub(crate) fn number(state: &AppState, key: &str) -> Option<f64> {
    state.settings().number(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 8.** Bounds REJECT, they do not clamp — and nothing is stored. The store
    /// is inspected directly: an out-of-range value must leave its buffer empty, because a
    /// flush after a rejected patch is how a capped value reaches the database.
    #[tokio::test]
    async fn an_out_of_range_write_errors_and_stores_nothing() {
        let state = crate::wiring::testing::state();
        // `auth.accessTokenTtl`'s bound is 3.6e6 … 2.592e9 **milliseconds**; one hour in
        // milliseconds is below the floor.
        for patch in [
            json!({"auth.accessTokenTtl": 3_600_000_i64 - 1}),
            json!({"gateway.maxBodyMb": 4096}),
            json!({"webSearch.maxResults": 0}),
            json!({"pricing.unknownKey": 1}),
            json!({"accounts.quarantineMs": "soon"}),
        ] {
            let err = apply_patch(&state, &patch)
                .await
                .expect_err("the patch must be refused");
            assert_eq!(err.status(), 400, "{patch}");
            assert_eq!(err.code(), "VALIDATION_ERROR");
            let store = state
                .admin
                .setting_store
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            assert!(store.pending().is_empty(), "{patch} stored a value");
        }
        // And the snapshot never moved.
        assert_eq!(number(&state, "gateway.maxBodyMb"), Some(25.0));
    }

    /// The accepted path is the other half: an in-range value is buffered, not written
    /// immediately, and the snapshot still does not change until the writer reloads it.
    #[tokio::test]
    async fn an_accepted_patch_is_buffered_and_not_yet_visible() {
        let state = crate::wiring::testing::state();
        let patch = json!({"gateway.maxBodyMb": 64});
        apply_patch(&state, &patch).await.expect("64 MB is in range");
        assert_eq!(
            state
                .admin
                .setting_store
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .pending()
                .len(),
            1
        );
        assert_eq!(
            number(&state, "gateway.maxBodyMb"),
            Some(25.0),
            "the snapshot is the reader's, refreshed by the writer"
        );
    }

    /// **A duration's bound is in milliseconds**, which is the unit the registry validates.
    /// One day is 86 400 000 ms, not 86 400 — and the default `24h` must pass its own bound.
    #[tokio::test]
    async fn a_duration_bound_is_in_milliseconds() {
        let state = crate::wiring::testing::state();
        // A day, expressed in **seconds**, is below the floor: a millisecond bound refuses it.
        let err = apply_patch(&state, &json!({"auth.accessTokenTtl": 86_400}))
            .await
            .expect_err("seconds are not milliseconds");
        assert_eq!(err.status(), 400);
        // The same day in milliseconds is accepted.
        apply_patch(&state, &json!({"auth.accessTokenTtl": 86_400_000_i64}))
            .await
            .expect("86 400 000 ms is one day");
        // And every declared default passes its own validation, which is the regression the
        // mixed units caused.
        for entry in definitions() {
            let default = entry.default_value(state.admin.settings_env.as_ref());
            assert!(
                wp_admin::settings::validate(entry, &default.to_json()).is_ok(),
                "{} rejects its own default",
                entry.key
            );
        }
    }
}
