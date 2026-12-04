//! `/settings/legal` — the documents the login page links to, and the sentence that links
//! them.
//!
//! Ported from `apps/api/src/routes/legal.ts` (the admin half; `GET /legal` is public and
//! lives in `routes/public`). The parsing, validation and marker bookkeeping are
//! `wp-features::legal`'s and are tested there; this module tree owns the stored rows and the
//! operations that must happen **in the same step**.
//!
//! ## A stored empty array is authoritative (`AGENTS.md` §9)
//!
//! Falling back to the template on an empty array resurrects the documents the moment the
//! last one is deleted — a deletion that undoes itself. `documents_from` therefore reads the
//! stored array and nothing else, and
//! `deleting_the_last_document_does_not_resurrect_the_template` states it.
//!
//! ## Two projections, because the editor and the login page want different things
//!
//! [`admin_document`] returns the **stored** fields: an editor that showed template fallbacks
//! would save them back as the operator's own text the first time they pressed save. The
//! login page gets [`content_document`], which fills the per-field fallbacks and parses the
//! body into sections. `LegalDocumentContent` carries no `Serialize` on purpose — its crate
//! keeps the wire shape out of the storage type — so the JSON is written here, where the
//! contract between the two pages is visible in one place.
//!
//! ## Deleting a document strips its footer marker, with the joining punctuation
//!
//! A marker naming a document that no longer exists renders as a link to nothing. Removing
//! the marker but leaving `and`/`,` behind leaves a sentence that reads like a typo, so
//! `remove_footer_token` takes the punctuation with it — which is why
//! [`documents::delete_with_footer`] is one function rather than two calls at the call site.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::State;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::{json, Value};
use wp_db::models::system_setting::SystemSettingRow;
use wp_features::legal::store::{documents_from, footer_from};
use wp_features::legal::{LegalDocumentInput, DOCUMENTS_KEY, FOOTER_KEY, LEGACY_KEYS, LIMITS};

use crate::error::ApiError;
use crate::routes::admin::gate::UsageView;
use crate::routes::admin::respond::{ok, Reply};
use crate::state::AppState;

mod documents;

#[cfg(test)]
mod tests;

/// The admin half of `/legal`.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/settings/legal", get(view))
        .route("/settings/legal/footer", put(documents::write_footer))
        .route("/settings/legal/order", put(documents::write_order))
        .route(
            "/settings/legal/documents/{id}",
            put(documents::write_document).delete(documents::delete_one),
        )
        .route("/settings/legal/documents/{id}/reset", post(documents::reset_one))
}

pub(crate) const SELECT: &str = "SELECT key, value, updated_at FROM system_settings \
                                 WHERE key = ANY($1) ORDER BY key";
pub(crate) const UPSERT: &str = "INSERT INTO system_settings (key, value, updated_at) \
                                 VALUES ($1, $2, now()) \
                                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, \
                                 updated_at = now()";
pub(crate) const DELETE: &str = "DELETE FROM system_settings WHERE key = $1";

pub(crate) fn stored_keys() -> Vec<String> {
    let mut keys = vec![DOCUMENTS_KEY.to_owned(), FOOTER_KEY.to_owned()];
    keys.extend(LEGACY_KEYS.iter().map(|key| (*key).to_owned()));
    keys
}

/// Every stored legal row, as the map the `wp-features` functions take.
pub(crate) async fn load(pool: &sqlx::PgPool) -> Result<BTreeMap<String, Value>, ApiError> {
    let rows = sqlx::query_as::<_, SystemSettingRow>(SELECT)
        .bind(stored_keys())
        .fetch_all(pool)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| Some((row.key, row.value.value().cloned()?)))
        .collect())
}

pub(crate) async fn write_row(
    state: &AppState,
    key: &str,
    value: Value,
) -> Result<(), ApiError> {
    sqlx::query(UPSERT)
        .bind(key)
        .bind(wp_db::JsonColumn::value_of(value))
        .execute(&state.infra.pool)
        .await?;
    Ok(())
}

/// Remove every legacy singleton key, which the first array write does.
pub(crate) async fn drop_legacy(state: &AppState) -> Result<(), ApiError> {
    for key in LEGACY_KEYS {
        sqlx::query(DELETE)
            .bind(key)
            .execute(&state.infra.pool)
            .await?;
    }
    Ok(())
}

/// One document as the **editor** reads it: the stored fields, with no template fallback.
///
/// A fallback here would be saved back as the operator's own text the first time they saved
/// the form, which silently rewrites a document nobody edited.
pub(crate) fn admin_document(document: &LegalDocumentInput) -> Value {
    json!({
        "id": document.id,
        "title": document.title,
        "body": document.body,
        "link": document.link,
        "logo": document.logo,
    })
}

/// The view the settings page renders: the documents **as stored**, plus the footer.
///
/// The login page's shape is `wp_features::legal::to_content`'s, projected into JSON by
/// `routes::public::legal` (its `document_json` exists because `LegalDocumentContent` is not
/// `Serialize`). This module deliberately does **not** restate that projection: two
/// projections of one document is how the editor and the page start disagreeing about what a
/// document is.
pub(crate) fn admin_view(rows: &BTreeMap<String, Value>) -> Value {
    json!({
        "documents": documents_from(rows).iter().map(admin_document).collect::<Vec<_>>(),
        "footer": { "text": footer_from(rows) },
        "limits": {
            "documents": LIMITS.documents,
            "title": LIMITS.title,
            "body": LIMITS.body,
            "footer": LIMITS.footer,
        },
    })
}

pub(crate) async fn view(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = load(&state.infra.pool).await?;
    Ok(ok(admin_view(&rows)))
}
