//! Groq: OpenAI-compatible, **without** tools.
//!
//! A declarative spec plus the shared adapter; there is no Groq-specific HTTP in the
//! TS source and none is invented here. The one decision is `tools: false`: Groq's
//! smaller models reject a `tools` array outright, and this account's lineup is
//! those models.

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
        id: ProviderName::Groq,
        label: "Groq".to_owned(),
        models_dev_id: Some("groq".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://api.groq.com/openai/v1".to_owned()),
        endpoints: vec![ProviderEndpoint::new("Groq", "https://api.groq.com/openai/v1")],
        models_url: Some("https://api.groq.com/openai/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(false, true, false),
    }
}

/// The shared adapter, with tools and stream usage off.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::Groq,
            default_endpoint: "https://api.groq.com/openai/v1",
            stream_usage: false,
            opencode: false,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}
