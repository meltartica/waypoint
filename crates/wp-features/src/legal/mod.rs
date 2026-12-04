//! Legal documents: the storage rules around the format and the footer.
//!
//! Ported from `services/legal.ts`. The format, the template and the validators live in
//! [`parse`], [`markers`] and [`footer`], which are pure and are what the tests exercise. This
//! module is only the storage **rules**, expressed over a plain map of `system_settings` rows so
//! that no database is needed to test them.
//!
//! ## One array, not two fixed keys
//!
//! The list used to be the pair `legal.terms` and `legal.privacy` with a fixed column each,
//! which meant a third policy — cookies, an SLA, an imprint — had nowhere to go and no way to be
//! linked from the login page. A single `legal.documents` array makes the count the operator's
//! decision: adding a policy is appending to an array, not adding a column, a route and a card.
//!
//! ## A stored empty array is AUTHORITATIVE
//!
//! Falling back to the template on an empty array resurrects `terms` and `privacy` the moment an
//! operator deletes the last document, which is a deletion that silently undoes itself. So
//! [`documents_from`] distinguishes "no array yet" (`None`) from "an array with nothing in it"
//! (`Some([])`), and only the former falls back.
//!
//! The legacy pair is read first and the template second, **per document**, so an operator who
//! customised only the terms keeps their terms and gets the shipped privacy policy rather than
//! an empty one. The first write of the new key deletes the pair, because from then on they are
//! stale copies of documents that live in the array.
//!
//! ## Why not in the instance-settings registry
//!
//! That registry holds single scalar values with bounds, rendered as one field each. A policy is
//! a document, edited in a textarea with its own validation, and putting it there would mean the
//! registry grew a type for "long text" that exists for exactly one row.



pub mod edit;
pub mod footer;
pub mod markers;
pub mod parse;
pub mod sections;
pub mod store;

pub use footer::{footer_text_from, template_document, DEFAULT_FOOTER_TEXT, LEGAL_TEMPLATE};
pub use markers::{
    append_footer_token, footer_token, footer_tokens, remove_footer_token, validate_footer,
};
pub use edit::{delete_document, reorder_documents, reset_document, upsert_document};
pub use store::{content, documents_from, documents_value, footer_from, to_content};
pub use parse::{
    parse_sections, validate_document, validate_document_id, validate_url, DocumentInput,
    LegalSection, ValidDocument,
};

/// The `system_settings` key holding the document array.
pub const DOCUMENTS_KEY: &str = "legal.documents";

/// The `system_settings` key holding the footer sentence.
pub const FOOTER_KEY: &str = "legal.footer";

/// Written by the pair-of-documents version. Read for compatibility, never written again.
pub const LEGACY_KEYS: [&str; 2] = ["legal.terms", "legal.privacy"];

/// The bounds the API reports and the validators enforce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LegalLimits {
    /// How many documents one instance may hold.
    pub documents: usize,
    /// The document key length: it is a marker and a URL segment.
    pub id: usize,
    /// The title length.
    pub title: usize,
    /// The body length: it is sent with the login page.
    pub body: usize,
    /// The footer sentence length.
    pub footer: usize,
    /// The link and logo length.
    pub url: usize,
}

/// The documented limits.
///
/// `documents` is a bound on the response the login page downloads, not a policy about how many
/// documents an operator may have: twenty is far past the handful a real instance carries, and
/// it is reported to the settings page so the count can be shown rather than hit by surprise.
pub const LIMITS: LegalLimits = LegalLimits {
    documents: 20,
    id: 32,
    title: 120,
    body: 20_000,
    footer: 500,
    url: 500,
};

/// One document as the settings page submits it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LegalDocumentInput {
    /// The key: a marker, a URL segment, and the identity of the row.
    pub id: String,
    /// The title.
    pub title: String,
    /// The raw body. Parsed on read, never on write.
    pub body: String,
    /// An absolute URL or a site-relative path, or empty.
    pub link: String,
    /// An image URL for the mark above the title, or empty.
    pub logo: String,
}

/// One document as the login page renders it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegalDocumentContent {
    /// The key.
    pub id: String,
    /// The title.
    pub title: String,
    /// The parsed sections.
    pub sections: Vec<LegalSection>,
    /// Where the document points, when it points somewhere.
    pub link: Option<String>,
    /// The mark shown above the title, when there is one.
    pub logo: Option<String>,
}

/// Everything the login page needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegalContent {
    /// The documents, in stored order.
    pub documents: Vec<LegalDocumentContent>,
    /// The sentence under the form.
    pub footer: String,
}



#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;
    use serde_json::Value;

    fn rows(value: Value) -> BTreeMap<String, Value> {
        BTreeMap::from([(DOCUMENTS_KEY.to_owned(), value)])
    }

    /// **The invariant.** A stored EMPTY array is authoritative: the template does not come
    /// back, because a deletion that undoes itself is worse than a blank page.
    #[test]
    fn a_stored_empty_array_is_authoritative() {
        let empty = rows(Value::Array(Vec::new()));
        assert!(documents_from(&empty).is_empty(), "the template must not resurrect");

        // No array at all: the template, so a fresh instance has documents.
        let fresh = BTreeMap::new();
        let documents = documents_from(&fresh);
        assert_eq!(documents.len(), 2);
        assert_eq!(documents[0].id, "terms");

        // The legacy pair wins per document, and the template fills the rest.
        let legacy = BTreeMap::from([(
            "legal.terms".to_owned(),
            json!({"title": "Our terms", "body": "## Mine\n\nour text"}),
        )]);
        let documents = documents_from(&legacy);
        assert_eq!(documents[0].title, "Our terms");
        assert_eq!(documents[0].body, "## Mine\n\nour text");
        assert_eq!(documents[1].title, "Privacy Policy", "the untouched one is the template");
    }

    /// A malformed entry is skipped rather than taking the list with it, duplicates are dropped,
    /// and the read path does not enforce content rules.
    #[test]
    fn a_malformed_entry_is_skipped_and_duplicates_are_dropped() {
        let stored = rows(json!([
            {"id": "terms", "title": "A", "body": "no heading at all"},
            {"id": "Terms", "title": "duplicate", "body": "## H\n\nx"},
            {"id": "has space", "title": "bad key", "body": "## H\n\nx"},
            {"id": "privacy", "title": "P", "body": "## H\n\np", "link": "javascript:x"}
        ]));
        let documents = documents_from(&stored);
        assert_eq!(documents.len(), 2, "a duplicate key and a bad key are dropped");
        assert_eq!(documents[0].title, "A", "a body with no heading still reads");
        assert_eq!(documents[1].link, "", "an unsafe link is dropped on read");
    }

    /// The rendered content falls back to the template per field, and the section parse comes
    /// from the stored text.
    #[test]
    fn the_rendered_content_parses_sections_and_falls_back_per_field() {
        let stored = rows(json!([
            {"id": "terms", "title": "", "body": "", "link": "https://a.test", "logo": ""}
        ]));
        let content = content(&stored);
        assert_eq!(content.documents.len(), 1);
        let rendered = &content.documents[0];
        assert_eq!(rendered.title, "Terms of Service");
        assert!(!rendered.sections.is_empty());
        assert_eq!(rendered.link.as_deref(), Some("https://a.test"));
        assert!(rendered.logo.is_none());
        assert_eq!(content.footer, DEFAULT_FOOTER_TEXT);
    }
}
