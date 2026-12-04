//! The request log row.
//!
//! `outcome` is a separate axis from `status_code` on purpose. A 200 that came
//! from the prompt cache, a 200 that streamed, and a 499 because the client hung
//! up are not the same event, and folding them into the status code is how
//! Cost/Usage ends up double-counting.

use crate::provider::ProviderName;
use serde::{Deserialize, Serialize};

/// How a request ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestOutcome {
    /// Served by a provider.
    Success,
    /// Served from the prompt cache: zero tokens, zero cost, zero TTFT.
    CacheHit,
    /// The provider failed and nothing usable came back.
    Failed,
    /// The caller disconnected. Recorded as 499, and the work stopped.
    ClientAbort,
    /// Refused by gateway policy before any provider was contacted. Nothing was
    /// billed, so this must never be logged as a provider failure.
    Refused,
}

impl RequestOutcome {
    /// The status code this outcome is recorded with.
    pub const fn status_code(self) -> u16 {
        match self {
            RequestOutcome::Success | RequestOutcome::CacheHit => 200,
            RequestOutcome::Failed => 502,
            RequestOutcome::ClientAbort => 499,
            RequestOutcome::Refused => 429,
        }
    }
}

/// One usage row. Written by exactly one function, so a failure path cannot leak
/// a row that the success path suppresses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLog {
    /// Row id.
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// Which provider served it, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderName>,
    /// The model that actually ran.
    pub model: String,
    /// Prompt tokens.
    pub input_tokens: u32,
    /// Completion tokens.
    pub output_tokens: u32,
    /// Cache-read tokens.
    pub cache_read_tokens: u32,
    /// Cache-write tokens.
    pub cache_write_tokens: u32,
    /// Cost in USD.
    pub cost: f64,
    /// True when no catalog price matched, so `cost` is 0 rather than an estimate.
    pub unpriced: bool,
    /// Time to first token. `None` on the buffered fallback, which is the only
    /// proof a provider actually streamed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u32>,
    /// Total wall time.
    pub latency_ms: u32,
    /// HTTP status returned to the caller.
    pub status_code: u16,
    /// How it ended.
    pub outcome: RequestOutcome,
    /// How many accounts were tried before one answered.
    pub upstream_attempts: u32,
    /// Error text, when there was one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// When it happened, ISO.
    pub timestamp: String,
}
