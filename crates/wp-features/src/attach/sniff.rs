//! What the bytes actually are.
//!
//! The single most consequential decision in attachment handling, which is why it has
//! its own file and its own test. `File.type` comes from the browser and `name` comes
//! from the user; neither is evidence. A `.pdf` that is really a ZIP would be handed to
//! the PDF parser, and a `.txt` full of binary would be pushed into the prompt as
//! mojibake that the model reads as content.
//!
//! Magic bytes are the only claim worth trusting. The extension is consulted in exactly
//! two places:
//!
//! 1. **Disambiguating a ZIP.** `PK\x03\x04` is both OOXML and a plain archive, so the
//!    archive's own directory is inspected for `word/document.xml`. This is stronger
//!    than the TS version, which trusted a `.docx` suffix — the suffix is a name, and
//!    the whole point of this module is that names are not evidence.
//! 2. **Naming a text MIME.** `.md`, `.csv` and `.json` are indistinguishable at the
//!    byte level, and the MIME is only cosmetic here.

use wp_types::AttachmentKind;

/// A sniffed type and the MIME to report with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sniffed {
    /// What the bytes are.
    pub kind: AttachmentKind,
    /// The MIME those bytes imply.
    pub mime_type: &'static str,
}

/// Identify `bytes`, using `filename` only for the two cases documented above.
pub fn sniff(bytes: &[u8], filename: &str) -> Sniffed {
    let sniffed = |kind, mime_type| Sniffed { kind, mime_type };

    if bytes.starts_with(b"%PDF-") {
        return sniffed(AttachmentKind::Pdf, "application/pdf");
    }
    if bytes.starts_with(b"PK\x03\x04") {
        // OOXML and a plain zip share the signature; the archive decides, not the name.
        if crate::attach::docx::contains_document_part(bytes) {
            return sniffed(
                AttachmentKind::Docx,
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            );
        }
        return sniffed(AttachmentKind::Unknown, "application/zip");
    }
    // Legacy .doc / OLE2 — OOXML readers cannot read it, so it is not "docx-ish".
    if bytes.starts_with(b"\xd0\xcf\x11\xe0") {
        return sniffed(AttachmentKind::Unknown, "application/msword");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return sniffed(AttachmentKind::Image, "image/png");
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return sniffed(AttachmentKind::Image, "image/jpeg");
    }
    if bytes.starts_with(b"GIF8") {
        return sniffed(AttachmentKind::Image, "image/gif");
    }
    // WEBP is "RIFF" .... "WEBP": the tag is at offset 8, not offset 0.
    if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WEBP" {
        return sniffed(AttachmentKind::Image, "image/webp");
    }

    if looks_like_text(bytes) {
        return sniffed(AttachmentKind::Text, text_mime(filename));
    }
    sniffed(AttachmentKind::Unknown, "application/octet-stream")
}

/// No NUL and fewer than 5% control bytes in the first 4 KB.
///
/// The NUL test matters on its own: a UTF-16 file has no NUL *ratio* problem but is
/// binary to a UTF-8 reader, and half a UTF-16 document read as UTF-8 is mojibake the
/// model will confidently summarise.
fn looks_like_text(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(4096)];
    if sample.is_empty() {
        return false;
    }
    if sample.contains(&0) {
        return false;
    }
    // Tab, LF and CR are legitimate; anything else below 0x20 is binary noise.
    let control = sample
        .iter()
        .filter(|byte| **byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r'))
        .count();
    control * 20 < sample.len()
}

/// The cosmetic MIME for a text file, from its extension.
fn text_mime(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".json") {
        "application/json"
    } else if lower.ends_with(".csv") {
        "text/csv"
    } else if lower.ends_with(".md") || lower.ends_with(".markdown") {
        "text/markdown"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html"
    } else if lower.ends_with(".xml") {
        "application/xml"
    } else {
        "text/plain"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docx() -> Vec<u8> {
        crate::attach::docx::test_support::minimal_docx("text")
    }

    /// **The invariant.** Type comes from the bytes, not the name: a `.pdf` holding a
    /// ZIP is not a PDF, and a `.pdf` holding PNG pixels is not a PDF either.
    #[test]
    fn the_type_comes_from_magic_bytes_not_the_filename() {
        let sniffed = sniff(&docx(), "report.pdf");
        assert_eq!(sniffed.kind, AttachmentKind::Docx);
        assert!(sniffed.mime_type.contains("wordprocessingml"));

        let png = b"\x89PNG\r\n\x1a\nrest".to_vec();
        assert_eq!(sniff(&png, "report.pdf").kind, AttachmentKind::Image);
        assert_eq!(sniff(&png, "report.pdf").mime_type, "image/png");

        assert_eq!(sniff(b"%PDF-1.7\n", "policy.docx").kind, AttachmentKind::Pdf);
    }

    /// A ZIP without the OOXML part is unsupported however it is named, and OLE2 is
    /// unsupported outright.
    #[test]
    fn a_zip_without_the_ooxml_part_and_ole2_are_unsupported() {
        let zip = crate::attach::docx::test_support::zip_without_document();
        assert_eq!(sniff(&zip, "notes.docx").kind, AttachmentKind::Unknown);
        assert_eq!(sniff(&zip, "notes.docx").mime_type, "application/zip");
        assert_eq!(sniff(b"\xd0\xcf\x11\xe0rest", "old.doc").kind, AttachmentKind::Unknown);
    }

    /// Text is decided by decoding, and the extension only names the MIME.
    #[test]
    fn text_is_decided_by_content_and_the_extension_only_names_the_mime() {
        assert_eq!(sniff(b"hello, world\n", "a.csv").kind, AttachmentKind::Text);
        assert_eq!(sniff(b"hello, world\n", "a.csv").mime_type, "text/csv");
        assert_eq!(sniff(b"{\"a\":1}", "a.json").mime_type, "application/json");
        assert_eq!(sniff(b"# title", "a.md").mime_type, "text/markdown");
        assert_eq!(sniff(b"plain", "a.unknown").mime_type, "text/plain");
        // A NUL byte means binary, whatever the name says.
        assert_eq!(sniff(b"hello\x00world", "a.txt").kind, AttachmentKind::Unknown);
        // A run of control bytes is binary too.
        let noisy = [&[0x01u8, 0x02, 0x03, 0x04, 0x05][..], &b"x"[..]].concat();
        assert_eq!(sniff(&noisy, "a.txt").kind, AttachmentKind::Unknown);
        assert_eq!(sniff(b"", "a.txt").kind, AttachmentKind::Unknown);
    }
}
