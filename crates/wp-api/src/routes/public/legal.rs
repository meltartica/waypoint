//! `GET /legal` — the public legal documents. **No credential, by design.** `no-store`.
//!
//! Ported from the public half of `apps/api/src/routes/legal.ts`, and the two facts that
//! matter are both `AGENTS.md` §9 lessons:
//!
//! 1. **It is a separate mount, not a path under `/settings`.** Inside an authenticated
//!    router it 401'd for exactly its audience: a visitor deciding whether to sign in.
//! 2. **It is `no-store`.** It was `public, max-age=60` for about ten minutes, and the cost
//!    was immediate — an operator saved new text, reloaded the login page, and read the old
//!    sentence, because the browser had the previous response and no way to know it changed.
//!    Two primary-key lookups are cheaper than a class of "my edit did not apply" bugs.
//!
//! ## A failed read shows the template
//!
//! [`wp_features::legal::store::content`] renders the shipped documents when the stored
//! array is absent, and **a stored empty array is authoritative** (falling back on empty
//! resurrects documents the moment the last one is deleted — a deletion that undoes itself).
//! A *database failure* is a third state, and it deliberately renders the template too: the
//! login page's footer must not go blank because Postgres blinked, and a visitor reading the
//! shipped terms is still better served than by a 503.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use wp_features::legal::store::content;

use crate::state::AppState;

use super::common::{no_store, CallerError};
use super::seams::request_seams;

/// The public shape of one document, which is what the login page renders.
///
/// Built by hand rather than derived: `wp-features`' legal types carry no serde derive
/// (they are a domain model, not a wire model), and a `#[derive(Serialize)]` there would put
/// the wire contract in a crate that has no HTTP. Sections are already parsed, so the client
/// never re-parses text.
fn document_json(document: &wp_features::legal::LegalDocumentContent) -> serde_json::Value {
    serde_json::json!({
        "id": document.id,
        "title": document.title,
        "sections": document
            .sections
            .iter()
            .map(|section| serde_json::json!({
                "heading": section.heading,
                "paragraphs": section.paragraphs,
            }))
            .collect::<Vec<_>>(),
        "link": document.link,
        "logo": document.logo,
    })
}

/// `GET /legal`.
pub async fn documents(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let rows = seams.settings.rows().await;
    if rows.is_none() {
        tracing::warn!("could not read the legal documents; rendering the shipped template");
    }
    let content = content(&rows.unwrap_or_default());
    let body = serde_json::json!({
        "success": true,
        "data": {
            "documents": content.documents.iter().map(document_json).collect::<Vec<_>>(),
            // An object with a `text` field, not a bare string: the login page reads
            // `footer.text`, and a string here makes that `undefined` — which crashed the
            // render in `footerParts(...)` instead of showing the sentence. The stored form
            // is `{"text": …}` for the same reason, so this is the same shape one layer up.
            "footer": { "text": content.footer },
        },
    });
    let mut response = Json(body).into_response();
    no_store(&mut response);
    response
}

/// The public mount answers no other path, which keeps `/legal/terms` a 404 rather than a
/// credential prompt: there is nothing there for an unauthenticated caller to be refused.
pub fn not_found() -> Response {
    CallerError::not_found("There is no legal document at that address.").into_response()
}

#[cfg(test)]
mod tests;
