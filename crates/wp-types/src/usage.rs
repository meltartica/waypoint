//! Token accounting.
//!
//! Cache counters are separate from input/output because providers bill them at
//! different rates, and folding them into `input_tokens` silently overcharges.

use serde::{Deserialize, Serialize};

/// Tokens consumed by one generation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    /// Prompt tokens billed.
    pub input_tokens: u32,
    /// Completion tokens billed.
    pub output_tokens: u32,
    /// Sum of the two, as the provider reports it.
    pub total_tokens: u32,
    /// Prompt tokens served from the provider's cache, when it reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u32>,
    /// Prompt tokens written to the provider's cache, when it reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u32>,
}

impl TokenUsage {
    /// Builds a usage record and derives `total_tokens` rather than trusting a
    /// provider to sum it correctly. Anthropic and Gemini both report totals that
    /// disagree with their own parts after cache accounting.
    pub fn new(input_tokens: u32, output_tokens: u32) -> Self {
        Self {
            input_tokens,
            output_tokens,
            total_tokens: input_tokens.saturating_add(output_tokens),
            cache_read_tokens: None,
            cache_write_tokens: None,
        }
    }
}
