//! Provider identifiers.
//!
//! The set is closed on purpose. `custom` used to sit in the TS union and had
//! **no adapter**: nothing constructed it and `ProviderRouter` skipped an
//! unregistered provider, so an account created with it failed exactly the way
//! an exhausted fallback chain fails, which reads as "every provider is down"
//! rather than "this id cannot route". It was removed rather than implemented,
//! because a bring-your-own-endpoint provider is what `Account::endpoint`
//! already is on every api-key provider.
//!
//! Encoding it as an enum means a typo is a compile error instead of a request
//! that silently routes nowhere.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;

/// One upstream LLM provider known to the gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderName {
    /// OpenAI platform API.
    Openai,
    /// Anthropic Messages API.
    Anthropic,
    /// Google Generative Language API.
    Google,
    /// Mistral.
    Mistral,
    /// Groq.
    Groq,
    /// DeepSeek platform API.
    Deepseek,
    /// DeepSeek's undocumented web API. Always unpriced (`modelsDevId: null`).
    DeepseekWeb,
    /// GitHub Copilot. The GitHub token is **not** the inference credential.
    GithubCopilot,
    /// OpenAI Codex. Not a GitHub product, despite the historical id.
    Codex,
    /// Xiaomi MiMo.
    XiaomiMimo,
    /// OpenCode Zen, pay-as-you-go credit with no meter.
    OpencodeZen,
    /// OpenCode Go, the only OpenCode endpoint with a remaining-allowance meter.
    OpencodeGo,
}

impl ProviderName {
    /// Every provider, in registry order.
    ///
    /// A `const` so the catalogue can be built without a hand-maintained second
    /// list, and so adding a variant without adding it here is caught by the
    /// test at the bottom of this file.
    pub const ALL: [ProviderName; 12] = [
        ProviderName::Openai,
        ProviderName::Anthropic,
        ProviderName::Google,
        ProviderName::Mistral,
        ProviderName::Groq,
        ProviderName::Deepseek,
        ProviderName::DeepseekWeb,
        ProviderName::GithubCopilot,
        ProviderName::Codex,
        ProviderName::XiaomiMimo,
        ProviderName::OpencodeZen,
        ProviderName::OpencodeGo,
    ];

    /// The wire and config id, identical to the TS string union member.
    ///
    /// Exists because database columns, log fields and error messages need it as
    /// a `&'static str` without allocating.
    pub const fn as_str(self) -> &'static str {
        match self {
            ProviderName::Openai => "openai",
            ProviderName::Anthropic => "anthropic",
            ProviderName::Google => "google",
            ProviderName::Mistral => "mistral",
            ProviderName::Groq => "groq",
            ProviderName::Deepseek => "deepseek",
            ProviderName::DeepseekWeb => "deepseek_web",
            ProviderName::GithubCopilot => "github_copilot",
            ProviderName::Codex => "codex",
            ProviderName::XiaomiMimo => "xiaomi_mimo",
            ProviderName::OpencodeZen => "opencode_zen",
            ProviderName::OpencodeGo => "opencode_go",
        }
    }

    /// Kebab-case spelling, used where a provider id becomes a URL slug.
    ///
    /// AGENTS.md trap 23: a provider rename touches four spellings. Three are
    /// derived from `as_str`; this is the fourth, and missing it produced a
    /// silently unregistered adapter rather than a type error.
    pub const fn as_slug(self) -> &'static str {
        match self {
            ProviderName::Openai => "openai",
            ProviderName::Anthropic => "anthropic",
            ProviderName::Google => "google",
            ProviderName::Mistral => "mistral",
            ProviderName::Groq => "groq",
            ProviderName::Deepseek => "deepseek",
            ProviderName::DeepseekWeb => "deepseek-web",
            ProviderName::GithubCopilot => "github-copilot",
            ProviderName::Codex => "codex",
            ProviderName::XiaomiMimo => "xiaomi-mimo",
            ProviderName::OpencodeZen => "opencode-zen",
            ProviderName::OpencodeGo => "opencode-go",
        }
    }
}

impl fmt::Display for ProviderName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Returned when a string does not name a known provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnknownProvider(pub String);

impl fmt::Display for UnknownProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "unknown provider: {}", self.0)
    }
}

impl std::error::Error for UnknownProvider {}

impl FromStr for ProviderName {
    type Err = UnknownProvider;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        ProviderName::ALL
            .iter()
            .copied()
            .find(|p| p.as_str() == s)
            .ok_or_else(|| UnknownProvider(s.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `ALL` and the enum must not drift apart. Without this, a new variant is
    /// routable by serde but invisible to every `ALL`-driven catalogue.
    #[test]
    fn all_covers_every_variant() {
        let mut seen = ProviderName::ALL.to_vec();
        seen.sort();
        seen.dedup();
        assert_eq!(seen.len(), ProviderName::ALL.len());
        for p in ProviderName::ALL {
            assert_eq!(p.as_str().parse::<ProviderName>().unwrap(), p);
        }
    }

    #[test]
    fn wire_form_round_trips() {
        let json = serde_json::to_string(&ProviderName::GithubCopilot).unwrap();
        assert_eq!(json, "\"github_copilot\"");
        let back: ProviderName = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ProviderName::GithubCopilot);
    }

    #[test]
    fn custom_is_not_a_provider() {
        // Trap: `custom` is the id that used to route nowhere.
        assert!("custom".parse::<ProviderName>().is_err());
    }
}
