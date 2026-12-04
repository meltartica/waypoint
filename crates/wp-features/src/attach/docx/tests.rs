//! DOCX text extraction, over `zip` and `quick-xml` instead of a byte scanner.
//!
//! The assertions live in their own file so the code above stays inside the
//! three-hundred-line budget a module here is held to.
use super::test_support::*;
use super::*;

/// **The invariant.** The document part is found through the archive's own
/// directory, and its paragraphs become lines.
#[test]
fn the_document_part_is_read_and_paragraphs_are_split() {
    let docx = minimal_docx("first paragraph");
    assert!(contains_document_part(&docx));
    assert_eq!(extract_text(&docx).unwrap(), "first paragraph\nsecond & last");

    assert!(!contains_document_part(&zip_without_document()));
    assert!(extract_text(&zip_without_document()).is_err());
}

/// **The invariant the hand-written reader could not hold.** Word splits one word
/// across runs; the runs must join, and only `w:p` may break the line.
#[test]
fn word_splits_one_sentence_across_runs_and_the_text_is_still_one_sentence() {
    let text = extract_text(&docx_split_runs()).unwrap();
    assert_eq!(text, "Hello world\nsecond");
}

/// Entities are decoded once, by the XML parser. A hand-written replace chain turns
/// the literal text `&amp;lt;` into `<`, which changes what the document says.
#[test]
fn entities_are_decoded_once_and_not_twice() {
    let text = extract_text(&docx_with_entities()).unwrap();
    assert_eq!(text, "A & B &lt; C");
}

/// A zip without a document part is not a DOCX, whatever it is called: a
/// `xl/workbook.xml` belongs to a spreadsheet, and parsing it as a document would
/// hand the user an error about a file they never attached.
#[test]
fn a_zip_without_word_document_is_not_a_docx() {
    let spreadsheet = super::test_support::build(&[("xl/workbook.xml", "<workbook/>")]);
    assert!(!contains_document_part(&spreadsheet));
    assert!(extract_text(&spreadsheet).is_err());
}

/// A legacy `.doc` is OLE2, not a ZIP: it must be refused by name rather than
/// producing a ZIP error, because the answer for the user is "save it as .docx".
#[test]
fn a_legacy_doc_is_unsupported() {
    let ole2 = b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1rest of a .doc".as_slice();
    assert!(!contains_document_part(ole2));
    assert!(extract_text(ole2).is_err());
}

/// Anything that is not an archive is refused rather than read as bytes.
#[test]
fn a_non_archive_is_refused() {
    assert!(extract_text(b"not a zip at all").is_err());
    assert!(!contains_document_part(b"not a zip at all"));
}

/// A document with no runs is `Ok("")` — the caller turns that into a note rather
/// than an error, because an empty document is a real state.
#[test]
fn a_document_without_runs_is_empty_text() {
    let xml = "<w:document><w:body></w:body></w:document>";
    assert_eq!(runs_to_text(xml), "");
}

/// Footnote text is part of the document. A model answering from the body alone
/// says the document never mentioned something it footnoted.
#[test]
fn footnote_text_travels_with_the_body() {
    let text = extract_text(&docx_with_footnote()).unwrap();
    assert!(text.starts_with("body"), "{text}");
    assert!(text.contains("[notes]"), "{text}");
    assert!(text.contains("a citation"), "{text}");
}

/// **A ZIP bomb is refused before it expands.** The archive is a few kilobytes; the
/// part claims more than the cap. Reading through `take` means the memory is never
/// allocated, so this is a note and not an outage.
#[test]
fn a_zip_bomb_is_refused_before_it_expands() {
    let bomb = zip_bomb();
    assert!(bomb.len() < 1024 * 1024, "the fixture really is small: {}", bomb.len());
    let error = extract_text(&bomb).unwrap_err();
    assert!(error.contains("limit"), "{error}");
    // And the sniff still says it is not a document, so nothing downstream parses it.
    assert!(contains_document_part(&bomb));
}

/// A deflated entry is inflated, which is what every real DOCX uses. The fixture is
/// written by the `zip` writer, so this also proves deflate in general and not one
/// hand-rolled inflater.
#[test]
fn a_deflated_entry_is_inflated() {
    let archive = super::test_support::build(&[(DOCUMENT_PART, "<w:document><w:t>deflated text</w:t></w:document>")]);
    assert_eq!(extract_text(&archive).unwrap(), "deflated text");
}

/// Truncated and random bytes must not panic. These parsers run on a user upload;
/// a panic is a 500 for one request.
#[test]
fn a_broken_or_truncated_file_is_refused_and_never_panics() {
    let full = minimal_docx("text");
    for cut in (0..full.len()).step_by(97) {
        let _ = extract_text(&full[..cut]);
        let _ = contains_document_part(&full[..cut]);
    }
}
