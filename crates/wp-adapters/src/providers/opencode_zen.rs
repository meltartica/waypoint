//! OpenCode Zen: pay-as-you-go credit, and a conversation id its router needs.
//!
//! The only provider-specific behaviour is [`crate::session::opencode`]: Zen (and Go)
//! ask clients to identify the conversation so the request can be routed and its
//! prompt cache reused. Without it nothing fails — the request is just slower — which
//! is why it is worth a named header rather than a comment.
//!
//! The account's API key lists its own `/models` (Bearer key); the catalogue is
//! account-scoped, so models.dev's wider `opencode` set must not be advertised.

use wp_types::ProviderName;

use crate::adapter::Adapter;
use crate::providers::openai_like::{OpenAiLike, OpenAiLikeOptions};
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderEndpoint, ProviderSpec,
};

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::OpencodeZen,
        label: "OpenCode Zen".to_owned(),
        models_dev_id: Some("opencode".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://opencode.ai/zen/v1".to_owned()),
        endpoints: vec![ProviderEndpoint::new(
            "OpenCode Zen",
            "https://opencode.ai/zen/v1",
        )],
        models_url: Some("https://opencode.ai/zen/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(true, true, true),
    }
}

/// The shared adapter, with the session headers on.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::OpencodeZen,
            default_endpoint: "https://opencode.ai/zen/v1",
            stream_usage: true,
            opencode: true,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}

