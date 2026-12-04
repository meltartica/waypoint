//! Attachment descriptors.
//!
//! `kind` comes from **magic bytes**, never from the filename or a client-supplied
//! MIME type. A `.pdf` that is really a ZIP would otherwise reach the wrong
//! parser, and the parser's guess about a hostile input is exactly what the
//! container-level safeguards do not cover.
//!
//! A PDF with no text layer is usually a scan. That is reported as a note rather
//! than as an empty attachment, because an attachment the user thinks carries text
//! but does not is the worst outcome: the model answers confidently about nothing.

use serde::{Deserialize, Serialize};

/// What the bytes actually are.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    /// PDF (`%PDF-`).
    Pdf,
    /// DOCX, an OOXML ZIP. `.doc` (OLE2) is NOT this and is unsupported.
    Docx,
    /// An image the vision path can read.
    Image,
    /// Plain text.
    Text,
    /// Recognised as none of the above.
    Unknown,
}

/// How a model will receive the attachment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisionPlan {
    /// Send the image parts as-is; the model reads images.
    Native,
    /// Extracted text travels as a text part.
    Text,
    /// A vision model describes it first, and the description travels as text.
    Describe,
    /// Not sent. Named in the prompt so the model says so rather than guessing.
    Skipped,
}

/// One attachment on a request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// Original filename, for display and for the "skipped" note only. Never used
    /// to decide `kind`.
    pub name: String,
    /// Sniffed from magic bytes.
    pub kind: AttachmentKind,
    /// Size in bytes.
    pub size: u64,
    /// How the model will receive it.
    pub plan: VisionPlan,
    /// Extracted text, when `plan` is `Text` or the PDF had a text layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// A note surfaced to the user instead of silently dropping content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}
