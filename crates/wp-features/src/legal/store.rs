//! Reading the stored documents: coercion, the legacy pair, and the rendered form.
//!
//! Split from `legal/mod.rs` at the 300-line budget, along the seam the TS already had between
//! reading and writing. Everything here is **lenient** on purpose: these run on the read path, so
//! a stored document that fails a content rule (a body with no heading, say) must still be shown
//! and edited rather than vanishing from the page that is supposed to fix it. The write path in
//! `legal/mod.rs` is where the rules apply.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::legal::footer::{footer_text_from, template_document, LEGAL_TEMPLATE};
use crate::legal::parse::{parse_sections, validate_document_id, validate_url};
use crate::legal::{
    LegalContent, LegalDocumentContent, LegalDocumentInput, DOCUMENTS_KEY, FOOTER_KEY, LIMITS,
};

/// Coerce a stored row into documents.
///
/// Deliberately **lenient**: this runs on the read path, so a stored document that fails a
/// content rule (a body with no heading, say) must still be shown and edited rather than
/// vanishing from the page that is supposed to fix it. Only the shape is enforced here; the
/// write path is where the rules apply.
pub fn documents_from(rows: &BTreeMap<String, Value>) -> Vec<LegalDocumentInput> {
    let Some(raw) = rows.get(DOCUMENTS_KEY) else {
        return legacy_or_template(rows);
    };
    let Some(entries) = raw.as_array() else {
        return legacy_or_template(rows);
    };
    let mut seen: Vec<String> = Vec::new();
    let mut documents = Vec::new();
    for entry in entries {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let id = validate_document_id(
            object.get("id").and_then(Value::as_str).unwrap_or_default(),
        );
        let Ok(id) = id else { continue };
        if seen.contains(&id) {
            continue;
        }
        seen.push(id.clone());
        documents.push(LegalDocumentInput {
            id,
            title: text_of(object.get("title")),
            body: text_of(object.get("body")).replace("\r\n", "\n"),
            link: validate_url(&text_of(object.get("link"))).unwrap_or_default(),
            logo: validate_url(&text_of(object.get("logo"))).unwrap_or_default(),
        });
        if documents.len() >= LIMITS.documents {
            break;
        }
    }
    // A stored array is authoritative even when it is EMPTY.
    documents
}

/// The legacy pair, then the template, per document.
fn legacy_or_template(rows: &BTreeMap<String, Value>) -> Vec<LegalDocumentInput> {
    LEGAL_TEMPLATE
        .iter()
        .map(|template| {
            let legacy = rows.get(&format!("legal.{}", template.id));
            let title = legacy
                .and_then(|value| value.get("title"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .unwrap_or(template.title);
            let body = legacy
                .and_then(|value| value.get("body"))
                .and_then(Value::as_str)
                .filter(|body| !body.trim().is_empty())
                .unwrap_or(template.body);
            LegalDocumentInput {
                id: template.id.to_owned(),
                title: title.to_owned(),
                body: body.to_owned(),
                link: String::new(),
                logo: String::new(),
            }
        })
        .collect()
}

/// A string field, or the empty string.
fn text_of(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// The footer sentence an instance renders.
pub fn footer_from(rows: &BTreeMap<String, Value>) -> String {
    footer_text_from(
        rows.get(FOOTER_KEY)
            .and_then(|value| value.get("text"))
            .and_then(Value::as_str),
    )
}

/// The public content: documents parsed, footer resolved.
pub fn content(rows: &BTreeMap<String, Value>) -> LegalContent {
    LegalContent {
        documents: documents_from(rows).iter().map(to_content).collect(),
        footer: footer_from(rows),
    }
}

/// One stored document, as the login page renders it.
pub fn to_content(document: &LegalDocumentInput) -> LegalDocumentContent {
    let template = template_document(&document.id);
    let body = if document.body.trim().is_empty() {
        template.map(|template| template.body).unwrap_or_default()
    } else {
        &document.body
    };
    let title = if document.title.trim().is_empty() {
        template.map(|template| template.title).unwrap_or(&document.id)
    } else {
        &document.title
    };
    LegalDocumentContent {
        id: document.id.clone(),
        title: title.to_owned(),
        sections: parse_sections(body),
        link: (!document.link.is_empty()).then(|| document.link.clone()),
        logo: (!document.logo.is_empty()).then(|| document.logo.clone()),
    }
}

/// The JSON array to write for a document list.
pub fn documents_value(documents: &[LegalDocumentInput]) -> Value {
    Value::Array(
        documents
            .iter()
            .map(|document| {
                json!({
                    "id": document.id,
                    "title": document.title,
                    "body": document.body,
                    "link": document.link,
                    "logo": document.logo,
                })
            })
            .collect(),
    )
}
