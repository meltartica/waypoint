//! **Invariant 9**: `GET /legal` takes no credential and answers `no-store`.

use super::*;
use crate::routes::public::harness::{app, get, seams, send};
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::sync::Arc;

/// **Invariant 9.** No credential, `no-store`, and the documents come back parsed.
///
/// Both halves matter: a `401` here is a `401` for exactly its audience (a visitor deciding
/// whether to sign in), and a `max-age` made a saved edit invisible to the operator who had
/// just saved it.
#[tokio::test]
async fn the_public_legal_page_needs_no_credential_and_is_never_cached() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(&app(state, seams()), get("/legal", None)).await;

    assert_eq!(response.status, StatusCode::OK, "no credential is presented");
    assert_eq!(
        response.headers.get("cache-control").map(|value| value.as_bytes()),
        Some(&b"no-store"[..]),
        "a max-age made a saved edit invisible"
    );
    let body: Value = response.json();
    assert_eq!(body["success"], json!(true));
    // A fresh install renders the shipped documents rather than an empty list.
    let documents = body["data"]["documents"].as_array().expect("documents");
    assert!(!documents.is_empty(), "the template is the fallback");
    // `{"text": …}`, not a bare string: the login page reads `footer.text`, and a string here
    // made that `undefined` — the previous version of this assertion called `as_str()` on the
    // footer, so it passed by agreeing with the bug. A test written from the same wrong idea
    // as the code is not a check.
    assert!(
        !body["data"]["footer"]["text"].as_str().unwrap_or_default().is_empty(),
        "the footer is an object carrying the sentence"
    );
    assert!(documents[0]["id"].is_string());
    assert!(
        documents[0]["sections"].is_array(),
        "parsed on the server, rendered by the client"
    );
}

/// A wrong sub-path is the dashboard's 404, not a credential prompt: there is nothing there
/// for an unauthenticated caller to be refused.
#[tokio::test]
async fn an_unknown_legal_path_is_a_404_not_a_credential_prompt() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(&app(state, seams()), get("/legal/terms", None)).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
}

/// A stored **empty** array is authoritative: falling back to the template on empty would
/// resurrect documents the moment the last one was deleted — a deletion that undoes itself.
#[test]
fn a_stored_empty_list_is_authoritative() {
    let mut rows = std::collections::BTreeMap::new();
    rows.insert(
        wp_features::legal::DOCUMENTS_KEY.to_owned(),
        json!([]),
    );
    let content = wp_features::legal::store::content(&rows);
    assert!(content.documents.is_empty(), "an empty list stays empty");
}

/// The document shape is the wire contract, built here rather than derived in `wp-features`
/// (which carries no serde).
#[test]
fn one_document_renders_its_parsed_sections() {
    let document = wp_features::legal::LegalDocumentContent {
        id: "terms".to_owned(),
        title: "Terms".to_owned(),
        sections: vec![wp_features::legal::parse::LegalSection {
            heading: "Use".to_owned(),
            paragraphs: vec!["Be reasonable.".to_owned()],
        }],
        link: None,
        logo: None,
    };
    let value = document_json(&document);
    assert_eq!(value["id"], json!("terms"));
    assert_eq!(value["sections"][0]["heading"], json!("Use"));
    assert_eq!(value["sections"][0]["paragraphs"][0], json!("Be reasonable."));
    assert_eq!(value["link"], Value::Null);
}
