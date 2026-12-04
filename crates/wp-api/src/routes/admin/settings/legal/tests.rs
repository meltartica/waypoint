//! The two rules the legal module owns, as tests: an empty array is authoritative, and a
//! deletion takes the footer marker with it.
//!
//! Both are decisions that look like details. The first is why a deletion does not undo
//! itself; the second is why a sentence does not end up reading `See and {privacy}`.

use std::collections::BTreeMap;

use serde_json::{json, Value};
use wp_features::legal::edit::reset_document;
use wp_features::legal::store::{documents_from, documents_value};
use wp_features::legal::{DOCUMENTS_KEY, FOOTER_KEY};

use super::documents::delete_with_footer;
use super::admin_view;

fn map(value: Value) -> BTreeMap<String, Value> {
    BTreeMap::from([(DOCUMENTS_KEY.to_owned(), value)])
}

fn doc(id: &str, title: &str) -> Value {
    json!([{ "id": id, "title": title, "body": "## One\nHello.", "link": "", "logo": "" }])
}

/// **Invariant 5, first half.** A stored empty array is authoritative: the settings page
/// shows nothing rather than a template, because falling back on empty resurrects the
/// documents the moment the last one is deleted.
#[test]
fn deleting_the_last_document_does_not_resurrect_the_template() {
    let rows = map(json!([]));
    assert!(documents_from(&rows).is_empty(), "an empty array is a decision");
    assert!(admin_view(&rows)["documents"].as_array().unwrap().is_empty());

    // The other side of the same rule: with no row at all, the template is the answer.
    let absent = BTreeMap::new();
    assert!(
        !documents_from(&absent).is_empty(),
        "a fresh instance ships with the template"
    );

    // And deleting the last stored document leaves an empty array, not the template.
    let rows = map(doc("terms", "Terms"));
    let (remaining, _) = delete_with_footer(&rows, "terms").expect("it was there");
    assert!(remaining.is_empty());
    assert!(documents_from(&map(documents_value(&remaining))).is_empty());
}

/// **Invariant 5, second half.** Deleting a document strips its footer marker **with the
/// joining punctuation**: `See {terms} and {privacy}` must read `See {privacy}`, not
/// `See and {privacy}`.
///
/// The stored footer is `{"text": …}`, which is what [`super::footer_from`] reads: a bare
/// string in that column is not a footer at all and silently falls back to the shipped
/// template, which is how the first version of this test ended up asserting against
/// `By clicking continue…` instead of against its own fixture.
#[test]
fn deleting_a_document_strips_its_marker_with_the_joining_punctuation() {
    let mut rows = map(doc("terms", "Terms"));
    rows.insert(
        FOOTER_KEY.to_owned(),
        json!({ "text": "By signing in you accept {terms} and {privacy}." }),
    );
    let (documents, footer) = delete_with_footer(&rows, "terms").expect("it was there");
    assert_eq!(documents.len(), 0, "the document is gone");
    assert!(!footer.contains("{terms}"), "{footer}");
    assert!(footer.contains("{privacy}"), "{footer}");
    assert!(
        !footer.contains("and {privacy}"),
        "the joining conjunction goes with the marker: {footer}"
    );
    assert!(footer.starts_with("By signing in you accept"), "{footer}");
}

/// The **editor** sees what is stored and the **login page** sees the rendered document.
///
/// A body that is empty in the store renders the shipped text; the editor must show the empty
/// body it will write back, or the first save silently adopts the template as the operator's
/// own words. The rendered side is `wp_features::legal::to_content`, which is the projection
/// `routes::public::legal` serialises; this module never restates it.
#[test]
fn the_editor_and_the_login_page_get_different_projections() {
    use wp_features::legal::store::to_content;

    let rows = map(json!([
        { "id": "terms", "title": "", "body": "", "link": "", "logo": "" }
    ]));
    let stored = &admin_view(&rows)["documents"][0];
    assert_eq!(stored["title"], json!(""), "the editor shows the stored title");
    assert_eq!(stored["body"], json!(""), "and the stored body");

    let documents = documents_from(&rows);
    let rendered = to_content(&documents[0]);
    assert_eq!(rendered.title, "Terms of Service", "the page fills the title");
    assert!(
        !rendered.sections.is_empty(),
        "and parses the body into sections: {rendered:?}"
    );
}

/// A document the operator added has no shipped text, so reset answers not-found rather
/// than silently emptying it.
#[test]
fn only_a_templated_document_can_be_reset() {
    let rows = map(json!([
        {"id": "terms", "title": "Terms", "body": "## A\nB", "link": "", "logo": ""},
        {"id": "custom", "title": "Custom", "body": "## C\nD", "link": "", "logo": ""},
    ]));
    assert!(reset_document(&rows, "terms").is_some());
    assert!(reset_document(&rows, "custom").is_none());
}
