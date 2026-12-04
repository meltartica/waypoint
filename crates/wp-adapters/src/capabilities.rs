//! What each adapter actually does, as opposed to what its spec claims.
//!
//! Two tables exist because they answer two different questions:
//!
//! - [`crate::ProviderCapabilities`] is published by `/providers` and is the
//!   TS spec's declaration, ported verbatim.
//! - [`effective`] is what the adapter will really put on the wire.
//!
//! They disagree, and the disagreements are real:
//!
//! - **Anthropic and Google declare `vision: true` but flatten images to text.**
//!   `anthropic-compat.ts` calls `contentToText` on every body and
//!   `google/adapter.ts` says so in a comment ("Gemini has no image path in this
//!   adapter yet"). A `tools`/`vision` bool that only one of the two tables reads
//!   is how a caller ends up believing an image was delivered.
//! - **`reasoning` is not in the spec at all.** It was a per-adapter accident: the
//!   OpenAI-compatible adapter forwards `reasoning_effort`, Anthropic streams
//!   `thinking_delta`, Google streams `thought: true` parts, and Codex needs
//!   `reasoning.summary` to be asked for. Declaring it once is what makes
//!   "does this provider support thinking" answerable without reading four files.

use wp_types::ProviderName;

/// What one adapter really sends and reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectiveCapabilities {
    /// Sends `tools` / `tool_choice` and reads calls back.
    pub tools: bool,
    /// Sends multimodal parts instead of flattening them to text.
    pub vision: bool,
    /// Forwards or requests reasoning output.
    pub reasoning: bool,
}

impl EffectiveCapabilities {
    /// Build one.
    pub const fn new(tools: bool, vision: bool, reasoning: bool) -> Self {
        Self {
            tools,
            vision,
            reasoning,
        }
    }
}

/// The effective capabilities of `provider`.
///
/// Kept as one exhaustive `match` rather than a table so adding a provider is a
/// compile error here, not a silently defaulted `false` in three adapters.
pub const fn effective(provider: ProviderName) -> EffectiveCapabilities {
    match provider {
        // Tools, images and `reasoning_effort` all pass through.
        ProviderName::Openai => EffectiveCapabilities::new(true, true, true),
        // `anthropic-compat.ts` flattens every body to text, so images are not
        // delivered even though the spec claims vision.
        ProviderName::Anthropic => EffectiveCapabilities::new(true, false, true),
        // No `functionDeclarations` is built (AGENTS.md, google row); bodies are
        // flattened to text too.
        ProviderName::Google => EffectiveCapabilities::new(false, false, true),
        // Groq's smaller models reject a `tools` array outright.
        ProviderName::Groq => EffectiveCapabilities::new(false, true, false),
        ProviderName::Deepseek => EffectiveCapabilities::new(true, true, true),
        // An undocumented web surface: text in, text out, no tool protocol.
        ProviderName::DeepseekWeb => EffectiveCapabilities::new(false, false, false),
        ProviderName::Mistral => EffectiveCapabilities::new(false, false, false),
        // Chat Completions with the Copilot token; the TS adapter sends no tools.
        ProviderName::GithubCopilot => EffectiveCapabilities::new(false, false, false),
        // The Responses API, with reasoning summaries asked for on the session path.
        ProviderName::Codex => EffectiveCapabilities::new(true, false, true),
        ProviderName::XiaomiMimo => EffectiveCapabilities::new(false, true, false),
        ProviderName::OpencodeZen => EffectiveCapabilities::new(true, true, true),
        ProviderName::OpencodeGo => EffectiveCapabilities::new(true, true, true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every provider must have a row. A `match` guarantees it compiles, but this
    /// pins the intent: no provider silently inherits a default.
    #[test]
    fn every_provider_has_a_row() {
        for provider in ProviderName::ALL {
            let caps = effective(provider);
            // Nothing is all-false-and-forgotten: a provider that supports nothing
            // at all must be a deliberate entry, and there are exactly two.
            if !caps.tools && !caps.vision && !caps.reasoning {
                assert!(
                    matches!(
                        provider,
                        ProviderName::Mistral | ProviderName::GithubCopilot
                            | ProviderName::DeepseekWeb
                    ),
                    "{provider} silently supports nothing"
                );
            }
        }
    }

    /// The two documented disagreements between spec and adapter, encoded so a
    /// future "fix" of the table has to face them.
    #[test]
    fn vision_is_not_taken_from_the_spec() {
        assert!(!effective(ProviderName::Anthropic).vision);
        assert!(!effective(ProviderName::Google).vision);
        // Groq and Xiaomi really do send multimodal parts as `image_url`.
        assert!(effective(ProviderName::Groq).vision);
        assert!(effective(ProviderName::XiaomiMimo).vision);
    }
}
