//! The five writes, and the two-step operations that must not be split at a call site.
//!
//! ## Creating a document appends its footer marker in the same step
//!
//! A document nobody links to cannot be opened from the login page, so a create that only
//! wrote the array would leave the new policy unreachable until the operator noticed and
//! edited the sentence by hand. `write_document` therefore appends the marker when the id is
//! new, and answers the whole view rather than the document.
//!
//! ## Deleting one is `delete_with_footer`, never two calls
//!
//! The document goes **and** its marker goes, with the joining punctuation. Two calls at a
//! call site is how the second one gets skipped on an early return, leaving a marker that
//! renders as a link to nothing.
//!
//! ## Reset exists only for a templated document
//!
//! A document the operator wrote has no shipped text, so a reset would either empty it or
//! invent a body. It answers **404** with a sentence saying to delete it instead — a silent
//! no-op would look like a button that does nothing.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_features::legal::edit::{
    delete_document, reorder_documents, reset_document, upsert_document,
};
use wp_features::legal::markers::{append_footer_token, remove_footer_token, validate_footer};
use wp_features::legal::parse::DocumentInput;
use wp_features::legal::store::{documents_from, documents_value, footer_from};
use wp_features::legal::{LegalDocumentInput, DOCUMENTS_KEY, FOOTER_KEY};

use crate::routes::admin::gate::SettingsManage;
use crate::routes::admin::respond::{invalid, not_found, ok, Reply};
use crate::state::AppState;

use super::{admin_view, drop_legacy, load, write_row};

pub(crate) async fn write_footer(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let rows = load(&state.infra.pool).await?;
    let ids: Vec<String> = documents_from(&rows).into_iter().map(|doc| doc.id).collect();
    let raw = body.get("text").and_then(Value::as_str).unwrap_or_default();
    // Both directions are checked: a marker naming nothing, and a document the sentence never
    // names (a document nobody links to cannot be opened from the login page at all).
    let text = validate_footer(raw, &ids).map_err(|errors| {
        invalid(
            "VALIDATION_ERROR",
            format!("The footer was rejected: {errors}"),
        )
    })?;
    write_row(&state, FOOTER_KEY, footer_row(text)).await?;
    let rows = load(&state.infra.pool).await?;
    Ok(who.acted(ok(admin_view(&rows))))
}

/// The stored shape of the footer sentence: `{"text": …}`.
///
/// **Not a bare string.** `wp_features::legal::store::footer_from` reads the `text` field, so a
/// string written here is not a footer at all: every read falls back to the shipped template,
/// the operator's sentence is silently ignored, and the page keeps showing `By clicking
/// continue…`. One function so the two writers below cannot spell it differently.
fn footer_row(text: String) -> Value {
    json!({ "text": text })
}

pub(crate) async fn write_document(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let rows = load(&state.infra.pool).await?;
    let input = DocumentInput {
        title: body.get("title").and_then(Value::as_str),
        body: body.get("body").and_then(Value::as_str),
        link: body.get("link").and_then(Value::as_str),
        logo: body.get("logo").and_then(Value::as_str),
    };
    let (documents, created) = upsert_document(&rows, &id, input).map_err(|faults| {
        let detail = faults
            .into_iter()
            .map(|(field, message)| format!("{field} {message}"))
            .collect::<Vec<String>>()
            .join("; ");
        invalid("VALIDATION_ERROR", format!("The document was rejected: {detail}"))
    })?;
    let key = documents
        .iter()
        .find(|document| document.id == id)
        .map(|document| document.id.clone())
        .unwrap_or_else(|| id.clone());
    write_row(&state, DOCUMENTS_KEY, documents_value(&documents)).await?;
    if created {
        // A new document nobody links to is unreachable: its marker is appended in the same
        // step, which is why this returns the whole view rather than the document.
        let footer = append_footer_token(&footer_from(&rows), &key);
        write_row(&state, FOOTER_KEY, footer_row(footer)).await?;
    }
    drop_legacy(&state).await?;
    let rows = load(&state.infra.pool).await?;
    Ok(who.acted(ok(admin_view(&rows))))
}

/// The one operation that must not be two: the document goes **and** its marker goes, with
/// the joining punctuation.
pub(crate) fn delete_with_footer(
    rows: &BTreeMap<String, Value>,
    id: &str,
) -> Option<(Vec<LegalDocumentInput>, String)> {
    let documents = delete_document(rows, id)?;
    let footer = remove_footer_token(&footer_from(rows), id);
    Some((documents, footer))
}

pub(crate) async fn delete_one(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let rows = load(&state.infra.pool).await?;
    let (documents, footer) = delete_with_footer(&rows, &id).ok_or_else(|| {
        not_found(&format!("There is no legal document called \"{id}\""))
    })?;
    write_row(&state, DOCUMENTS_KEY, documents_value(&documents)).await?;
    write_row(&state, FOOTER_KEY, footer_row(footer)).await?;
    drop_legacy(&state).await?;
    let rows = load(&state.infra.pool).await?;
    Ok(who.acted(ok(admin_view(&rows))))
}

pub(crate) async fn reset_one(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let rows = load(&state.infra.pool).await?;
    let documents = reset_document(&rows, &id).ok_or_else(|| {
        not_found(&format!(
            "\"{id}\" has no shipped text to reset to. Delete it instead"
        ))
    })?;
    write_row(&state, DOCUMENTS_KEY, documents_value(&documents)).await?;
    drop_legacy(&state).await?;
    let rows = load(&state.infra.pool).await?;
    Ok(who.acted(ok(admin_view(&rows))))
}

pub(crate) async fn write_order(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let ids: Vec<String> = body
        .get("ids")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .ok_or_else(|| {
            invalid(
                "VALIDATION_ERROR",
                "Send the document keys in the order you want.",
            )
        })?;
    let rows = load(&state.infra.pool).await?;
    let documents = reorder_documents(&rows, &ids).ok_or_else(|| {
        invalid(
            "VALIDATION_ERROR",
            "Send the document keys in the order you want.",
        )
    })?;
    write_row(&state, DOCUMENTS_KEY, documents_value(&documents)).await?;
    let rows = load(&state.infra.pool).await?;
    Ok(who.acted(ok(admin_view(&rows))))
}
