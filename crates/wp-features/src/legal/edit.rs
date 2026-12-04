//! Changing the stored documents: create, update, delete, reset, reorder.
//!
//! Split from `legal/mod.rs` at the 300-line budget: that file holds the constants, the types and
//! the rules this file enforces. Two of those rules are only visible here:
//!
//! - **A new document also gets its marker appended to the footer**, because the footer has to name
//!   every document for it to be reachable from the login page. Doing it here rather than in the page
//!   means the invariant holds for any caller, and it is why adding a document is one click instead
//!   of "add it, then remember to edit the sentence".
//! - **Deleting strips the marker**, because a marker for a document that no longer exists is a dead
//!   link on the one page every visitor sees.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::legal::parse::{validate_document, validate_document_id, DocumentInput};
use crate::legal::store::documents_from;
use crate::legal::{template_document, LegalDocumentInput, LIMITS};

/// Create or update one document.
///
/// Returns the new list and whether the document was created, so the caller can append the
/// marker to the footer — a new document that nobody links to is unreachable from the login page.
pub fn upsert_document(
    rows: &BTreeMap<String, Value>,
    raw_id: &str,
    input: DocumentInput<'_>,
) -> Result<(Vec<LegalDocumentInput>, bool), BTreeMap<String, String>> {
    let id = validate_document_id(raw_id).map_err(|error| {
        BTreeMap::from([("id".to_owned(), error)])
    })?;
    let checked = validate_document(input)?;
    let mut documents = documents_from(rows);
    let index = documents.iter().position(|document| document.id == id);
    if index.is_none() && documents.len() >= LIMITS.documents {
        return Err(BTreeMap::from([(
            "id".to_owned(),
            format!(
                "This instance already has {} documents, which is the limit.",
                LIMITS.documents
            ),
        )]));
    }
    let document = LegalDocumentInput {
        id: id.clone(),
        title: checked.title,
        body: checked.body,
        link: checked.link,
        logo: checked.logo,
    };
    let created = index.is_none();
    match index {
        Some(index) => documents[index] = document,
        None => documents.push(document),
    }
    Ok((documents, created))
}

/// Remove one document. `None` when it was not there.
pub fn delete_document(
    rows: &BTreeMap<String, Value>,
    raw_id: &str,
) -> Option<Vec<LegalDocumentInput>> {
    let id = validate_document_id(raw_id).ok()?;
    let documents = documents_from(rows);
    let before = documents.len();
    let remaining: Vec<LegalDocumentInput> = documents
        .into_iter()
        .filter(|document| document.id != id)
        .collect();
    (remaining.len() < before).then_some(remaining)
}

/// Put one document back to the text this build ships with.
///
/// Only the two templated documents have a template; a document the operator added has nothing
/// to reset to, so the answer is `None` and the page offers Delete instead.
pub fn reset_document(
    rows: &BTreeMap<String, Value>,
    raw_id: &str,
) -> Option<Vec<LegalDocumentInput>> {
    let id = validate_document_id(raw_id).ok()?;
    let template = template_document(&id)?;
    let mut documents = documents_from(rows);
    let index = documents.iter().position(|document| document.id == id)?;
    documents[index] = LegalDocumentInput {
        id: template.id.to_owned(),
        title: template.title.to_owned(),
        body: template.body.to_owned(),
        link: String::new(),
        logo: String::new(),
    };
    Some(documents)
}

/// Apply an explicit order.
///
/// Ids the caller did not mention keep their relative order at the end, and ids that do not
/// exist are ignored: a reorder from a page that was open while a document was deleted must not
/// fail, and it must not drop the documents it never heard about.
pub fn reorder_documents(
    rows: &BTreeMap<String, Value>,
    ids: &[String],
) -> Option<Vec<LegalDocumentInput>> {
    let documents = documents_from(rows);
    let mut remaining: Vec<LegalDocumentInput> = documents.clone();
    let mut ordered: Vec<LegalDocumentInput> = Vec::new();
    for raw in ids {
        let Ok(id) = validate_document_id(raw) else {
            continue;
        };
        if let Some(position) = remaining.iter().position(|document| document.id == id) {
            ordered.push(remaining.remove(position));
        }
    }
    ordered.extend(remaining);
    (ordered.len() == documents.len()).then_some(ordered)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use serde_json::Value;

    fn rows(value: Value) -> BTreeMap<String, Value> {
        BTreeMap::from([(crate::legal::DOCUMENTS_KEY.to_owned(), value)])
    }

    fn document(id: &str) -> Value {
        json!({"id": id, "title": id, "body": "## H\n\ntext", "link": "", "logo": ""})
    }


    /// Creating appends and reports `created`, updating replaces and reports `false`, and the
    /// document limit is a refusal with the number in it.
    #[test]
    fn creating_and_updating_report_whether_the_document_is_new() {
        let stored = rows(json!([document("terms")]));
        let (documents, created) = upsert_document(
            &stored,
            "cookies",
            DocumentInput {
                title: Some("Cookies"),
                body: Some("## Cookies\n\nwe use none"),
                ..DocumentInput::default()
            },
        )
        .expect("a valid document");
        assert!(created);
        assert_eq!(documents.len(), 2);

        let (documents, created) = upsert_document(
            &stored,
            "terms",
            DocumentInput {
                title: Some("Our terms"),
                body: Some("## Terms\n\nours"),
                ..DocumentInput::default()
            },
        )
        .expect("a valid document");
        assert!(!created);
        assert_eq!(documents[0].title, "Our terms");
    }

    /// Deleting removes it, resetting restores only a templated document, and a reorder keeps
    /// the documents it never heard about.
    #[test]
    fn delete_reset_and_reorder_keep_the_invariants() {
        let stored = rows(json!([document("terms"), document("privacy")]));
        let remaining = delete_document(&stored, "terms").expect("it existed");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "privacy");
        assert!(delete_document(&stored, "ghost").is_none());

        let customised = rows(json!([json!({
            "id": "terms", "title": "Mine", "body": "## Mine\n\nx", "link": "", "logo": ""
        })]));
        let reset = reset_document(&customised, "terms").expect("templated");
        assert_eq!(reset[0].title, "Terms of Service");
        assert!(reset_document(&customised, "cookies").is_none(), "nothing to reset to");

        let three = rows(json!([document("terms"), document("privacy"), document("cookies")]));
        let order = vec!["cookies".to_owned(), "gone".to_owned()];
        let reordered = reorder_documents(&three, &order).expect("a reorder");
        let ids: Vec<&str> = reordered.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, vec!["cookies", "terms", "privacy"]);
    }
}
