//! DOCX text extraction, on a real ZIP reader and a real XML reader.
//!
//! ## Why this replaced a hand-written scanner
//!
//! An earlier version walked the central directory itself and found `<w:t>` runs with
//! `str::find`, to avoid fetching a new dependency graph. Two things were wrong with
//! that, and only one of them was obvious:
//!
//! - It could not read ZIP64 or an archive written with data descriptors, and it treated
//!   the absence of its own marker bytes as an error rather than as a format it did not
//!   understand.
//! - **It joined text runs by byte offset, not by structure.** Word splits a sentence
//!   across runs arbitrarily — a spell-check state, a bolded word, a language change —
//!   so `<w:t>Hel</w:t><w:t>lo</w:t>` is one word, while `<w:p>` is where the line ends.
//!   Scanning for the next `</w:p>` after each run happens to work on a document written
//!   by one program and produces a paragraph break in the middle of a sentence on the
//!   next. Structure has to come from the parser.
//!
//! Both crates are pure Rust and were checked to build here with no C toolchain
//! (docs/rust-porting-guide.md §3).
//!
//! ## Why the sniff asks this module
//!
//! `PK\x03\x04` is both OOXML and a plain archive, and the extension is not evidence
//! (see `attach::sniff`). So the archive itself is asked whether it carries
//! `word/document.xml`: a rename to `.docx` no longer convinces the sniffer, and a
//! `.docx` exported as a plain ZIP no longer reaches the parser.

use std::io::Read as _;

/// The part every DOCX must contain.
pub const DOCUMENT_PART: &str = "word/document.xml";

/// Parts whose text belongs to the document's prose.
///
/// Footnotes and endnotes carry real content — a citation, a correction, a definition —
/// and a model answering from the body alone will say a document never mentioned
/// something it footnoted. Appended after the body, labelled, rather than inlined where
/// they belong: placing them at their reference marker needs the marker numbering, and
/// a wrong placement reads as though the note were part of the sentence.
pub const NOTE_PARTS: [&str; 2] = ["word/footnotes.xml", "word/endnotes.xml"];

/// Ceiling on the decompressed bytes of one part.
///
/// A ZIP bomb is a few kilobytes that expands to gigabytes, and this runs on a file a
/// user uploaded. 64 MB is far more than any text layer needs (the caller truncates at
/// 200,000 characters anyway) and far less than what would hurt the process. The cap is
/// enforced by reading through `Read::take`, so the memory is never allocated: a stream
/// that would expand to 4 GB never gets past 64 MB of it.
pub const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;

/// Ceiling on how many archive entries are walked.
///
/// The document part is looked up by name, so this bounds only the scan for it. A
/// hostile archive can list a million entries; walking them all is a free CPU burn.
pub const MAX_ENTRIES: usize = 4096;

/// True when the archive carries [`DOCUMENT_PART`], i.e. it is really OOXML.
///
/// Deliberately not "is it a ZIP": a `.xlsx`, a `.jar` and a `.pptx` are all ZIPs, and
/// feeding one to a document parser produces an error message about a file the user did
/// not think they had attached.
pub fn contains_document_part(bytes: &[u8]) -> bool {
    let Ok(mut archive) = open(bytes) else {
        return false;
    };
    // Scoped so the borrow of `archive` that `by_name` hands out ends before the archive
    // itself is dropped at the end of the function.
    let present = archive.by_name(DOCUMENT_PART).is_ok();
    present
}

/// Extract the document's text, paragraph breaks preserved.
///
/// `Err` only when the archive cannot be read at all or has no document part; an OOXML
/// document with no text is `Ok("")`, which the caller turns into a note.
pub fn extract_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive = open(bytes)?;
    let body = read_part(&mut archive, DOCUMENT_PART)?;

    let mut out = runs_to_text(&body);
    for part in NOTE_PARTS {
        if let Ok(xml) = read_part(&mut archive, part) {
            let notes = runs_to_text(&xml);
            if !notes.trim().is_empty() {
                out.push_str("\n[notes]\n");
                out.push_str(notes.trim_end());
            }
        }
    }
    Ok(out.trim_end().to_owned())
}

/// Open the archive, refusing one that is not a ZIP at all.
fn open(bytes: &[u8]) -> Result<zip::ZipArchive<std::io::Cursor<&[u8]>>, String> {
    // Checked before the crate sees the bytes: a `.pdf` that reached this function
    // should answer "not a document", not a ZIP error about a signature.
    if !bytes.starts_with(b"PK\x03\x04") && !bytes.starts_with(b"PK\x05\x06") {
        return Err("not an archive".to_owned());
    }
    let archive =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|err| format!("{err}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!("the archive lists more than {MAX_ENTRIES} entries"));
    }
    Ok(archive)
}

/// The decompressed bytes of one part, bounded by [`MAX_PART_BYTES`].
fn read_part(
    archive: &mut zip::ZipArchive<std::io::Cursor<&[u8]>>,
    name: &str,
) -> Result<String, String> {
    let entry = archive
        .by_name(name)
        .map_err(|_| format!("no {name} in the archive"))?;
    // The declared size is a claim by the archive; the `take` is what actually bounds
    // the read, and it is checked afterwards so a truncated part is reported rather than
    // silently parsed as though it were complete.
    let declared = entry.size();
    if declared > MAX_PART_BYTES {
        return Err(format!("{name} declares {declared} bytes, over the {MAX_PART_BYTES} limit"));
    }
    let mut buffer = Vec::new();
    entry
        .take(MAX_PART_BYTES)
        .read_to_end(&mut buffer)
        .map_err(|err| format!("could not read {name}: {err}"))?;
    if buffer.len() as u64 >= MAX_PART_BYTES {
        return Err(format!("{name} expanded past the {MAX_PART_BYTES}-byte limit"));
    }
    Ok(String::from_utf8_lossy(&buffer).into_owned())
}

/// The text of a document part: one line per `w:p`, with `w:tab` and `w:br` honoured.
///
/// Runs are joined **within** a paragraph and the break is emitted on `w:p`, which is the
/// only boundary Word guarantees. Entity references are decoded by the parser, so a
/// literal `&amp;` in the source arrives as `&` without a hand-written replace chain —
/// and a document containing the text `&amp;lt;` survives, which a replace chain turns
/// into `<`.
pub fn runs_to_text(xml: &str) -> String {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut out = String::new();
    let mut in_text = false;
    loop {
        match reader.read_event() {
            // `local_name` drops the namespace prefix, so `w:p`, `w:pict:p` and a
            // document that binds the namespace to a different letter all match.
            Ok(Event::Start(start)) => match start.local_name().as_ref() {
                "p" => {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                }
                "t" => in_text = true,
                _ => {}
            },
            Ok(Event::Empty(empty)) => match empty.local_name().as_ref() {
                "tab" => out.push('\t'),
                "br" | "cr" => out.push('\n'),
                _ => {}
            },
            Ok(Event::End(end)) => match end.local_name().as_ref() {
                "t" => in_text = false,
                // A table cell is a boundary too: without it a row of cells runs into
                // one word, which is wrong in a way that reads as the document's fault.
                "tc" => out.push('\t'),
                _ => {}
            },
            Ok(Event::Text(text)) if in_text => {
                // Entity references do not arrive here: this parser emits each `&…;` as
                // its own `GeneralRef` event, which is why the arm below exists. Text is
                // the literal run between them.
                out.push_str(&text);
            }
            Ok(Event::GeneralRef(reference)) if in_text => {
                // A numeric reference resolves to a character; a named one is one of the
                // five predefined XML entities. Anything else is left as written rather
                // than dropped, because the document said *something* there and a gap is
                // worse than an odd character.
                match reference.resolve_char_ref() {
                    Ok(Some(character)) => out.push(character),
                    _ => match predefined_entity(&reference) {
                        Some(text) => out.push_str(text),
                        None => {
                            out.push('&');
                            out.push_str(&reference);
                            out.push(';');
                        }
                    },
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    // A trailing tab from a final empty cell, then the per-paragraph breaks, both read
    // as formatting noise in a prompt.
    out.lines().map(str::trim_end).collect::<Vec<_>>().join("\n").trim_end().to_owned()
}

/// The five entities XML defines, and nothing else.
///
/// A document that writes `&nbsp;` is relying on HTML's entity set, which XML does not
/// have; resolving it would be inventing a character the document did not declare.
fn predefined_entity(name: &str) -> Option<&'static str> {
    match name {
        "lt" => Some("<"),
        "gt" => Some(">"),
        "amp" => Some("&"),
        "apos" => Some("'"),
        "quot" => Some("\""),
        _ => None,
    }
}

/// Fixtures: real, minimal ZIP archives built by the `zip` writer, so the reader is
/// tested against the format rather than against bytes that merely resemble it.
#[cfg(test)]
pub(crate) mod test_support {
    /// A ZIP with a `word/document.xml` carrying `text` in one paragraph.
    pub(crate) fn minimal_docx(text: &str) -> Vec<u8> {
        let document = format!(
            "<?xml version=\"1.0\"?><w:document xmlns:w=\"urn:w\"><w:body>\
             <w:p><w:r><w:t>{text}</w:t></w:r></w:p>\
             <w:p><w:r><w:t xml:space=\"preserve\">second &amp; last</w:t></w:r></w:p>\
             </w:body></w:document>"
        );
        build(&[
            ("[Content_Types].xml", "<Types/>"),
            (super::DOCUMENT_PART, document.as_str()),
        ])
    }

    /// A ZIP with no document part: a `.docx` name on a plain archive.
    pub(crate) fn zip_without_document() -> Vec<u8> {
        build(&[("hello.txt", "not a document")])
    }

    /// Two runs that are one word, split the way Word splits them, in one paragraph.
    pub(crate) fn docx_split_runs() -> Vec<u8> {
        build(&[(
            super::DOCUMENT_PART,
            "<w:document><w:body><w:p><w:r><w:t>Hel</w:t></w:r>\
             <w:r><w:t>lo wor</w:t></w:r><w:r><w:t>ld</w:t></w:r></w:p>\
             <w:p><w:r><w:t>second</w:t></w:r></w:p></w:body></w:document>",
        )])
    }

    /// A document that references an entity-looking string literally.
    pub(crate) fn docx_with_entities() -> Vec<u8> {
        build(&[(
            super::DOCUMENT_PART,
            "<w:document><w:body><w:p><w:r>\
             <w:t>A &amp; B &amp;lt; C</w:t></w:r></w:p></w:body></w:document>",
        )])
    }

    /// A document whose body carries a footnote reference.
    pub(crate) fn docx_with_footnote() -> Vec<u8> {
        build(&[
            (
                super::DOCUMENT_PART,
                "<w:document><w:body><w:p><w:r><w:t>body</w:t></w:r></w:p></w:body></w:document>",
            ),
            (
                "word/footnotes.xml",
                "<w:footnotes><w:footnote><w:p><w:r><w:t>a citation</w:t></w:r></w:p>\
                 </w:footnote></w:footnotes>",
            ),
        ])
    }

    /// An archive whose document part expands past the read cap: a ZIP bomb, in the
    /// shape that matters (a small archive, an enormous declared or actual size).
    pub(crate) fn zip_bomb() -> Vec<u8> {
        // Highly compressible, and deliberately larger than the per-part cap.
        let payload = "A".repeat(super::MAX_PART_BYTES as usize + 1024);
        build(&[(super::DOCUMENT_PART, &payload)])
    }

    /// A real ZIP, written by the `zip` writer.
    pub(crate) fn build(entries: &[(&str, &str)]) -> Vec<u8> {
        use std::io::Write as _;
        use zip::write::SimpleFileOptions;
        let mut sink = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut sink);
            let options = SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (name, body) in entries {
                writer.start_file(*name, options).expect("a writable entry");
                writer.write_all(body.as_bytes()).expect("a writable body");
            }
            writer.finish().expect("a finished archive");
        }
        sink.into_inner()
    }
}

#[cfg(test)]
mod tests;
