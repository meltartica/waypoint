//! Decide how each attachment reaches the model.
//!
//! The gateway sits in front of providers with wildly different abilities, and the same
//! attachment has to work across all of them. Sending an image to a text-only model is an
//! outright rejection, and silently **dropping** it is worse: the model answers as if the user
//! attached nothing, with no hint that anything was lost.
//!
//! So there are four outcomes per attachment, and the last is what makes this honest:
//!
//! 1. `native` — the model accepts this kind; send the bytes.
//! 2. `text` — extracted text is enough (every non-image file).
//! 3. `describe` — the model cannot see images, so a vision model describes it and the
//!    description travels as text.
//! 4. `skipped` — reported **in the prompt** with a reason, so the user learns why instead of
//!    wondering whether the model ignored them.
//!
//! The two facts about the *model* — what it accepts, and the describe step itself — are in
//! `attach/vision.rs`; this file is the decision and its rendering.

use wp_types::{AttachmentKind, VisionPlan};

use crate::attach::vision::ModelCapabilities;
use crate::attach::IngestedAttachment;

/// How the bytes will be delivered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// The model accepts this kind; send it as-is.
    Native,
    /// Extracted text travels as a text part.
    Text,
    /// A vision model describes it first.
    Describe,
    /// Not sent, and named in the prompt so the model says so.
    Skipped,
}

impl Delivery {
    /// The wire spelling, matching [`VisionPlan`].
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Text => "text",
            Self::Describe => "describe",
            Self::Skipped => "skipped",
        }
    }

    /// The domain enum the wire types carry.
    pub const fn plan(self) -> VisionPlan {
        match self {
            Self::Native => VisionPlan::Native,
            Self::Text => VisionPlan::Text,
            Self::Describe => VisionPlan::Describe,
            Self::Skipped => VisionPlan::Skipped,
        }
    }
}

/// One attachment, with the decision about how it travels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentPlan {
    /// The ingested file.
    pub attachment: IngestedAttachment,
    /// How it reaches the model.
    pub delivery: Delivery,
    /// The vision model's reading, for `describe`.
    pub description: Option<String>,
    /// Why it could not be delivered, for `skipped`.
    pub reason: Option<String>,
}

impl AttachmentPlan {
    /// The domain attachment, for a caller that wants the wire shape.
    pub fn to_domain(&self) -> wp_types::Attachment {
        wp_types::Attachment {
            name: self.attachment.name.clone(),
            kind: self.attachment.kind,
            size: self.attachment.bytes as u64,
            plan: self.delivery.plan(),
            text: (!self.attachment.text.is_empty()).then(|| self.attachment.text.clone()),
            note: self.reason.clone().or_else(|| self.attachment.note.clone()),
        }
    }
}

/// Decide how one attachment travels, and say why when it cannot.
pub fn plan_attachment(
    capabilities: ModelCapabilities,
    attachment: IngestedAttachment,
) -> AttachmentPlan {
    let (delivery, reason) = decide(capabilities, &attachment);
    AttachmentPlan {
        attachment,
        delivery,
        description: None,
        reason,
    }
}

/// The decision, separated so the reason is always paired with it.
fn decide(
    capabilities: ModelCapabilities,
    attachment: &IngestedAttachment,
) -> (Delivery, Option<String>) {
    match attachment.kind {
        AttachmentKind::Image if capabilities.accepts_images => (Delivery::Native, None),
        AttachmentKind::Image => (Delivery::Describe, None),
        AttachmentKind::Unknown => (
            Delivery::Skipped,
            Some(
                attachment
                    .note
                    .clone()
                    .unwrap_or_else(|| "unsupported file type".to_owned()),
            ),
        ),
        _ if !capabilities.accepts_files => (
            Delivery::Skipped,
            Some("this model does not accept file attachments".to_owned()),
        ),
        _ if attachment.text.is_empty() => (
            Delivery::Skipped,
            Some(
                attachment
                    .note
                    .clone()
                    .unwrap_or_else(|| "no readable text".to_owned()),
            ),
        ),
        _ => (Delivery::Text, None),
    }
}

/// Build the prompt block for attachments that arrive as text.
///
/// `plans` is consulted so a **skipped** attachment is named here rather than vanishing: the
/// model is told to say plainly that these were not included instead of guessing at their
/// contents.
pub fn text_prompt_for(plans: &[AttachmentPlan]) -> String {
    let deliverable: Vec<&AttachmentPlan> = plans
        .iter()
        .filter(|plan| matches!(plan.delivery, Delivery::Text | Delivery::Describe))
        .collect();
    let skipped: Vec<&AttachmentPlan> = plans
        .iter()
        .filter(|plan| plan.delivery == Delivery::Skipped)
        .collect();

    let mut blocks: Vec<String> = Vec::new();
    let attachments: Vec<IngestedAttachment> = deliverable
        .iter()
        .map(|plan| plan.attachment.clone())
        .collect();
    let file_text = crate::attach::attachments_to_prompt(&attachments);
    if !file_text.is_empty() {
        blocks.push(file_text);
    }

    // Described images become text too, clearly marked so the model knows it is reading a
    // description rather than the image itself.
    for plan in &deliverable {
        if plan.delivery == Delivery::Describe {
            if let Some(description) = &plan.description {
                blocks.push(format!(
                    "[Image: {}]\n<<<IMAGE_DESCRIPTION\n{description}\nIMAGE_DESCRIPTION>>>",
                    plan.attachment.name
                ));
            }
        }
    }

    if !skipped.is_empty() {
        let lines: Vec<String> = skipped
            .iter()
            .map(|plan| {
                format!(
                    "- {}: {}",
                    plan.attachment.name,
                    plan.reason.as_deref().unwrap_or("could not be read")
                )
            })
            .collect();
        blocks.push(format!(
            "The user also attached the following, which could NOT be read. Tell them plainly \
             that these were not included rather than guessing at their contents:\n{}",
            lines.join("\n")
        ));
    }

    blocks.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachment(name: &str, kind: AttachmentKind, text: &str) -> IngestedAttachment {
        IngestedAttachment {
            name: name.into(),
            kind,
            mime_type: "application/pdf".into(),
            bytes: 10,
            text: text.into(),
            data_base64: None,
            note: None,
        }
    }

    /// **The invariant, part one.** A text-only model gets images **described**, not dropped, and
    /// a model that accepts images gets the bytes.
    #[test]
    fn a_text_only_model_has_images_described_rather_than_dropped() {
        let image = IngestedAttachment {
            data_base64: Some("AAA".into()),
            ..attachment("chart.png", AttachmentKind::Image, "")
        };
        let planned = plan_attachment(ModelCapabilities::text_only(), image.clone());
        assert_eq!(planned.delivery, Delivery::Describe);

        let planned = plan_attachment(
            ModelCapabilities { accepts_images: true, accepts_files: true },
            image,
        );
        assert_eq!(planned.delivery, Delivery::Native);
        assert_eq!(planned.to_domain().plan, VisionPlan::Native);
    }

    /// **The invariant, part two.** A skipped attachment is NAMED in the prompt with its reason:
    /// silence is what makes a model answer about a document it never saw.
    #[test]
    fn a_skipped_attachment_is_named_in_the_prompt() {
        let unsupported = IngestedAttachment {
            note: Some("Unsupported file type.".into()),
            ..attachment("archive.zip", AttachmentKind::Unknown, "")
        };
        let planned = plan_attachment(ModelCapabilities::text_only(), unsupported);
        assert_eq!(planned.delivery, Delivery::Skipped);
        let prompt = text_prompt_for(&[planned]);
        assert!(prompt.contains("archive.zip: Unsupported file type."), "{prompt}");
        assert!(prompt.contains("could NOT be read"));
    }

    /// A file with text travels as text, and a described image arrives as a marked block.
    #[test]
    fn text_reaches_the_prompt_and_a_description_arrives_marked() {
        let pdf = plan_attachment(
            ModelCapabilities::text_only(),
            attachment("report.pdf", AttachmentKind::Pdf, "the numbers"),
        );
        assert_eq!(pdf.delivery, Delivery::Text);
        let prompt = text_prompt_for(&[pdf]);
        assert!(prompt.contains("<<<FILE\nthe numbers\nFILE>>>"), "{prompt}");

        let image = IngestedAttachment {
            data_base64: Some("AAA".into()),
            ..attachment("chart.png", AttachmentKind::Image, "")
        };
        let mut described = plan_attachment(ModelCapabilities::text_only(), image);
        described.description = Some("a bar chart of revenue".into());
        let prompt = text_prompt_for(&[described]);
        assert!(prompt.contains("<<<IMAGE_DESCRIPTION\na bar chart of revenue"));
        assert!(prompt.contains("[Image: chart.png]"));
    }
}
