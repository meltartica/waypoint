//! The provider modules: one file per provider, plus the two shared shapes.
//!
//! Twelve modules and two shared ones:
//!
//! - [`openai_like`] is the adapter for every provider that speaks OpenAI's
//!   `/chat/completions` format. Seven of the twelve differ only in auth, base URL
//!   and three booleans, so they are declarative specs that build it.
//! - [`compat`] is that format's message/tool/stream mapping.
//!
//! The other five keep their own adapter because they genuinely differ: `anthropic`
//! (`input_schema`, content blocks), `google` (key in the query, no tool
//! declarations), `codex` (Responses API, flat tools, `client_version`),
//! `github_copilot` (a minted credential) and `deepseek_web` (an undocumented web
//! API).
//!
//! Each provider module exports exactly two things — `spec()` and `adapter(&Env)` —
//! which is what makes [`crate::registry`] one line per provider.

pub mod anthropic;
pub mod anthropic_compat;
pub mod codex;
pub mod compat;
pub mod deepseek;
pub mod deepseek_web;
pub mod github_copilot;
pub mod gemini_compat;
pub mod google;
pub mod groq;
pub mod mistral;
pub mod openai;
pub mod openai_like;
pub mod opencode_go;
pub mod opencode_zen;
pub mod responses_compat;
pub mod xiaomi_mimo;
