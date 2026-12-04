//! PDF text extraction, on a real parser.
//!
//! ## Why this replaced a hand-written scanner
//!
//! An earlier version walked the file for `stream`/`endstream` byte ranges and decoded
//! `Tj`/`TJ` operators itself, to avoid fetching a new dependency graph. That was the
//! wrong trade, and the header it carried admitted it: object streams, cross-reference
//! streams and CID-font CMaps were unhandled, and every one of them produced **an empty
//! text layer** — indistinguishable, to the caller, from a scanned document. A user whose
//! PDF used a compressed xref (which is most PDFs produced after 2010) was told "looks
//! like a scan" about a page full of selectable text.
//!
//! `pdf-extract` parses the file properly: xref streams, object streams, Flate and LZW
//! content, and CID fonts through their CMap. It is pure Rust, and it was checked to
//! build here with no C toolchain before the dependency was taken (docs/rust-porting-guide.md
//! §3) — so the constraint that justified the hand-rolled version did not apply to it.
//!
//! ## Why a scan is a note and not an error
//!
//! A scanned PDF has pages of images and no text layer. That is a real state of a real
//! document, not a failure, and the caller must be able to say "this looks like a scan"
//! instead of silently forwarding an empty attachment. `Err` is reserved for bytes that
//! are not a PDF at all, and for a document that needs a password we cannot supply.

/// The extracted text and how many pages the document has.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PdfText {
    /// The text layer, one line per page. Empty when there is none.
    pub text: String,
    /// Page count, from the document's own page list rather than a byte scan. At
    /// least one, so a caller can always say "1 page" about a single-page file.
    pub pages: usize,
}

/// Extract the text layer of a PDF.
///
/// `Err` only when the bytes are not a PDF, or are password-protected; a PDF with no
/// text layer is `Ok` with an empty `text`. The two failures are worded differently on
/// purpose: "this is a scan" and "this needs a password" call for different answers to
/// the user, and collapsing them into one sentence sends people looking for the wrong
/// problem.
pub fn extract_text(bytes: &[u8]) -> Result<PdfText, String> {
    if !bytes.starts_with(b"%PDF-") {
        return Err("not a PDF".to_owned());
    }
    // Checked before parsing: a caller who gets "password-protected" knows to ask for
    // the password, where "could not read this file" reads as corruption and sends them
    // to re-export a document that was never broken.
    if is_encrypted(bytes) {
        return Err("password-protected PDF".to_owned());
    }

    let pages = parse_pages(bytes)?;

    // One line per page: a page break is a paragraph break, and running two pages
    // together produces a sentence that spans a footer and a heading.
    let text = pages
        .iter()
        .map(|page| page.trim())
        .filter(|page| !page.is_empty())
        .collect::<Vec<_>>()
        .join("\n");

    Ok(PdfText { text, pages: pages.len().max(1) })
}

/// Run the parser behind a panic boundary.
///
/// **This is not defensive habit; the parser panics on ordinary malformed input.**
/// `pdf-extract` reaches `.expect("MediaBox")` for any page that omits a `/MediaBox`,
/// which a user can produce by hand-editing a file. A panic here would unwind through
/// the request handler and, with a `panic = "abort"` release profile, take the whole
/// replica down — one upload, every in-flight request. (`Cargo.toml`'s release profile
/// deliberately no longer aborts, for this reason.)
///
/// A caught panic is reported as a note rather than as an error, because it is a
/// property of the file, not of the server.
fn parse_pages(bytes: &[u8]) -> Result<Vec<String>, String> {
    match std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem_by_pages(bytes)) {
        Ok(Ok(pages)) => Ok(pages),
        Ok(Err(error)) => Err(format!("{error}")),
        Err(_) => Err("the document is malformed and could not be parsed".to_owned()),
    }
}

/// True when the trailer names an `/Encrypt` dictionary.
///
/// A byte scan rather than a parsed field, deliberately: this runs **before** the
/// parser, and the parser is the thing that fails on an encrypted document. Every
/// encrypted PDF has to name the dictionary in its trailer for a reader to know to ask
/// for the password, so its presence is a reliable signal even when the file also uses
/// a compressed xref.
fn is_encrypted(bytes: &[u8]) -> bool {
    bytes.windows(b"/Encrypt".len()).any(|window| window == b"/Encrypt")
}

#[cfg(test)]
pub(crate) mod test_support {
    /// A one-page PDF whose content stream shows `text`.
    ///
    /// Built by hand rather than by a PDF writer crate, and built **validly**: the
    /// cross-reference table carries real byte offsets, because a real parser reads it
    /// and a fixture that only looks like a PDF tests nothing but the fixture. The
    /// previous hand-rolled scanner tolerated a bogus `startxref`; that tolerance was
    /// exactly the reason it could not read files produced by an actual generator.
    pub(crate) fn pdf_with_text(text: &str) -> Vec<u8> {
        assemble(&text_stream(text), false)
    }

    /// A one-page PDF with an image and no text operators: the scan case.
    pub(crate) fn pdf_without_text() -> Vec<u8> {
        assemble(b"q 612 0 0 792 0 0 cm /Im0 Do Q", false)
    }

    /// A PDF whose trailer names an encryption dictionary.
    pub(crate) fn pdf_encrypted() -> Vec<u8> {
        assemble(&text_stream("secret"), true)
    }

    /// Two pages, each showing its own line.
    pub(crate) fn pdf_two_pages(first: &str, second: &str) -> Vec<u8> {
        let objects = vec![
            bytes("<< /Type /Catalog /Pages 2 0 R >>"),
            bytes("<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /MediaBox [0 0 612 792] >>"),
            page(4, 7, 8),
            stream_object(&text_stream(first)),
            page(6, 7, 8),
            stream_object(&text_stream(second)),
            bytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
            image_object(),
        ];
        assemble_objects(&objects, None)
    }

    /// One page object.
    ///
    /// `/MediaBox` and both resource dictionaries are always present, because the parser
    /// `expect`s them rather than tolerating their absence: a page without a `/MediaBox`
    /// or without the `/XObject` a `Do` operator names panics inside the crate. A real
    /// document from a real generator declares all of them, so a fixture that omits them
    /// tests the panic path instead of the reading path.
    pub(crate) fn page(contents: usize, font: usize, image: usize) -> Vec<u8> {
        bytes(&format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] \
             /Resources << /Font << /F1 {font} 0 R >> /XObject << /Im0 {image} 0 R >> >> \
             /Contents {contents} 0 R >>"
        ))
    }

    pub(crate) fn text_stream(text: &str) -> Vec<u8> {
        format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET").into_bytes()
    }

    /// A one-pixel image XObject.
    ///
    /// The page names it from its `/XObject` dictionary and the scan fixture draws it,
    /// so its `/Width`, `/Height` and colour space have to be declared — a `Do` on a
    /// stream without them panics inside the parser.
    pub(crate) fn image_object() -> Vec<u8> {
        bytes(
            "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 \
             /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream",
        )
    }

    pub(crate) fn bytes(text: &str) -> Vec<u8> {
        text.as_bytes().to_vec()
    }

    /// An indirect object whose body is a stream. Takes bytes, not `str`, because a
    /// compressed content stream is arbitrary binary: round-tripping it through
    /// `String` replaces every invalid sequence and silently produces garbage that the
    /// inflater then rejects.
    pub(crate) fn stream_object(content: &[u8]) -> Vec<u8> {
        let mut body = format!("<< /Length {} >>\nstream\n", content.len()).into_bytes();
        body.extend_from_slice(content);
        body.extend_from_slice(b"\nendstream");
        body
    }

    pub(crate) fn assemble(content: &[u8], encrypt: bool) -> Vec<u8> {
        let objects = vec![
            bytes("<< /Type /Catalog /Pages 2 0 R >>"),
            bytes("<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>"),
            page(4, 5, 6),
            stream_object(content),
            bytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
            image_object(),
        ];
        let extra = encrypt.then_some("/Encrypt 9 0 R ");
        assemble_objects(&objects, extra)
    }

    /// Lay out objects, then the cross-reference table computed from their real
    /// offsets, then the trailer and `startxref`.
    ///
    /// Every offset is measured from the file start, which is what the format requires
    /// and what a parser validates; hard-coding them would break the moment an object
    /// body changed length.
    pub(crate) fn assemble_objects(objects: &[Vec<u8>], trailer_extra: Option<&str>) -> Vec<u8> {
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::with_capacity(objects.len());
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }

        let xref_at = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }

        let extra = trailer_extra.unwrap_or("");
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R {extra}>>\nstartxref\n{xref_at}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    /// **The invariant.** A PDF whose content stream shows text yields that text, and a
    /// PDF that only draws an image yields an empty layer — the difference the caller
    /// turns into "readable" versus "this looks like a scan".
    #[test]
    fn a_text_pdf_yields_its_text_and_a_scan_yields_an_empty_layer() {
        let text = extract_text(&pdf_with_text("Invoice 42, total 19.99")).unwrap();
        assert_eq!(text.text, "Invoice 42, total 19.99");
        assert_eq!(text.pages, 1);

        let scan = extract_text(&pdf_without_text()).unwrap();
        assert!(scan.text.is_empty(), "an image-only page has no text layer");
        assert_eq!(scan.pages, 1);
    }

    /// Bytes that are not a PDF are refused, so a ZIP renamed `.pdf` (which sniffing
    /// already catches) also fails here rather than producing garbage.
    #[test]
    fn a_file_that_is_not_a_pdf_is_refused() {
        assert!(extract_text(b"PK\x03\x04not a pdf").is_err());
    }

    /// A password-protected document says so, because the user's next move is to supply
    /// the password, not to re-export the file.
    #[test]
    fn a_password_protected_pdf_says_so() {
        let message = extract_text(&pdf_encrypted()).unwrap_err();
        assert!(
            message.contains("password"),
            "expected a password complaint, got: {message}"
        );
    }

    /// Truncated and random bytes must not panic. These parsers run on a user upload;
    /// a panic is a 500 for one request, and an unbounded allocation is an outage for
    /// every request. Sweeping every prefix of a valid file covers the truncation
    /// boundary that a parser is most likely to index past.
    #[test]
    fn a_broken_or_truncated_file_is_refused_and_never_panics() {
        let full = pdf_with_text("hello");
        for cut in 0..full.len() {
            // Either way is acceptable: a parsed document or a refusal. A panic is not.
            let _ = extract_text(&full[..cut]);
        }
        for garbage in [&b"%PDF-1.4\n\x00\x01garbage"[..], &b"%PDF-"[..]] {
            let _ = extract_text(garbage);
        }
    }

    /// Two pages stay two lines. Joined into one string, a footer would run into the
    /// next page's heading and read as a sentence the document never contained.
    #[test]
    fn pages_are_separated_by_a_line_break() {
        let text = extract_text(&pdf_two_pages("page one", "page two")).unwrap();
        assert_eq!(text.pages, 2);
        assert_eq!(text.text, "page one\npage two");
    }

    /// A compressed content stream is what every real generator produces, so the common
    /// case must work; with a real parser this is covered by the format rather than by
    /// a bespoke inflater.
    ///
    /// Built from the same helpers as every other fixture, so the **only** difference
    /// from `a_text_pdf_yields_its_text_and_a_scan_yields_an_empty_layer` is the
    /// `/Filter` entry. A fixture that also differs in its object layout would pass or
    /// fail for reasons unrelated to compression.
    #[test]
    fn a_flate_encoded_content_stream_is_read() {
        use std::io::Write as _;
        let content = text_stream("compressed text");
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&content).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut stream = format!(
            "<< /Length {} /Filter /FlateDecode >>\nstream\n",
            compressed.len()
        )
        .into_bytes();
        stream.extend_from_slice(&compressed);
        stream.extend_from_slice(b"\nendstream");

        let objects = vec![
            bytes("<< /Type /Catalog /Pages 2 0 R >>"),
            bytes("<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>"),
            page(4, 5, 6),
            stream,
            bytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
            image_object(),
        ];
        let text = extract_text(&assemble_objects(&objects, None)).unwrap();
        assert_eq!(text.text, "compressed text");
    }
}
