//! Vision: what a model can take, and how an image reaches one that cannot see.
//!
//! Split from `attach/plan.rs` at the 300-line budget: that file decides **which** of the four
//! deliveries applies, and this one holds the two things about the *model* — its capabilities
//! and the describe step — plus the prompt the describe step sends.
//!
//! ## Capabilities come from data, not a list of model names
//!
//! `models.dev` publishes the whole provider object in `ModelPrice.config`, including
//! `modalities.input` and an `attachment` flag, so the question is answered from the catalog.
//! A hardcoded list of vision models would be stale within a week.
//!
//! Only an explicit `attachment: false` disqualifies a file attachment. Absent means the catalog
//! has no opinion, and treating "unknown" as "cannot attach" would deny file support to every
//! model the snapshot does not describe — the same mistake that would empty the model listing if
//! it were used there.

use serde_json::Value;
use wp_types::{ChatRequest, Message, MessageContent};

use crate::ChatExecutor;

/// The sentence a vision model is asked with.
///
/// Framed as an observation task rather than "look at this": a vision model asked to be helpful
/// starts answering the user's implied question instead of reporting what is in the picture, and
/// the answer is then written from a summary of a summary.
pub const VISION_PROMPT: &str = "Describe this image precisely and completely for someone who \
     cannot see it. Report all visible text verbatim, then diagrams, layout, and any notable \
     details. Do not answer questions about it; only describe it.";

/// What a model can take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelCapabilities {
    /// `modalities.input` contains `image`.
    pub accepts_images: bool,
    /// No explicit `attachment: false` in the catalog.
    pub accepts_files: bool,
}

impl ModelCapabilities {
    /// A text-only model: the shape that makes `describe` necessary.
    pub const fn text_only() -> Self {
        Self {
            accepts_images: false,
            accepts_files: true,
        }
    }

    /// Read the capabilities out of a `ModelPrice.config` value.
    pub fn from_config(config: &Value) -> Self {
        let input = config
            .get("modalities")
            .and_then(|modalities| modalities.get("input"))
            .and_then(Value::as_array);
        Self {
            accepts_images: input.is_some_and(|modalities| {
                modalities
                    .iter()
                    .any(|modality| modality.as_str() == Some("image"))
            }),
            accepts_files: config.get("attachment").and_then(Value::as_bool) != Some(false),
        }
    }
}

impl Default for ModelCapabilities {
    fn default() -> Self {
        Self::text_only()
    }
}

/// Describe an image with a model that **can** see it.
///
/// A failed description must not fail the request: `None` makes the caller degrade to `skipped`
/// and say so. Losing the image is bad; losing the whole reply is worse.
pub async fn describe_image<E: ChatExecutor>(
    executor: &E,
    image_base64: &str,
    mime_type: &str,
    model: &str,
) -> Option<String> {
    let request = ChatRequest {
        model: model.to_owned(),
        messages: vec![Message {
            role: wp_types::MessageRole::User,
            content: MessageContent::Parts(vec![
                wp_types::ContentPart::Text {
                    text: VISION_PROMPT.to_owned(),
                },
                wp_types::ContentPart::Image {
                    mime_type: mime_type.to_owned(),
                    data: image_base64.to_owned(),
                },
            ]),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }],
        ..ChatRequest::default()
    };
    let response = executor.run_turn(request).await.ok()?;
    let text = response.content.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Capabilities come from the catalog, and only an explicit `attachment: false` disqualifies
    /// a file attachment.
    #[test]
    fn capabilities_come_from_the_catalog_and_absence_is_not_a_refusal() {
        let vision = serde_json::json!({"modalities": {"input": ["text", "image"]}});
        assert!(ModelCapabilities::from_config(&vision).accepts_images);
        assert!(ModelCapabilities::from_config(&vision).accepts_files);

        let text_only = serde_json::json!({"modalities": {"input": ["text"]}});
        assert!(!ModelCapabilities::from_config(&text_only).accepts_images);

        let no_attachments = serde_json::json!({"attachment": false});
        assert!(!ModelCapabilities::from_config(&no_attachments).accepts_files);
        // Absent config: no opinion, so files are still accepted.
        assert!(ModelCapabilities::from_config(&Value::Null).accepts_files);
        assert!(!ModelCapabilities::from_config(&Value::Null).accepts_images);
    }

    /// A failed description is `None`, never an error: the caller degrades to skipped. A
    /// successful one asks the observation question, not "look at this".
    #[tokio::test]
    async fn a_failed_description_is_none_and_never_an_error() {
        struct Failing;
        impl ChatExecutor for Failing {
            async fn run_turn(
                &self,
                _request: ChatRequest,
            ) -> Result<wp_types::ChatResponse, crate::ExecError> {
                Err(crate::ExecError::new("vision model is down"))
            }
        }
        assert_eq!(describe_image(&Failing, "AAA", "image/png", "gpt-4o").await, None);

        struct Describing;
        impl ChatExecutor for Describing {
            async fn run_turn(
                &self,
                request: ChatRequest,
            ) -> Result<wp_types::ChatResponse, crate::ExecError> {
                let MessageContent::Parts(parts) = &request.messages[0].content else {
                    panic!("an image turn is multimodal");
                };
                let wp_types::ContentPart::Text { text } = &parts[0] else {
                    panic!("the text part comes first");
                };
                assert!(text.starts_with("Describe this image precisely"));
                Ok(wp_types::ChatResponse {
                    id: "v1".into(),
                    provider: wp_types::ProviderName::Openai,
                    model: request.model,
                    content: "a bar chart".into(),
                    finish_reason: wp_types::FinishReason::Stop,
                    usage: wp_types::TokenUsage::new(1, 1),
                    latency_ms: 1,
                    tool_calls: None,
                })
            }
        }
        assert_eq!(
            describe_image(&Describing, "AAA", "image/png", "gpt-4o")
                .await
                .as_deref(),
            Some("a bar chart")
        );
    }
}
