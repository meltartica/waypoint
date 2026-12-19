//! OpenCode Go: the one OpenCode endpoint with a published meter.
//!
//! Go is why the Quota page has an `opencode_go` source and Zen has none: Go
//! publishes a remaining allowance, Zen bills against a balance and publishes
//! nothing, so Zen must show as "unavailable" rather than as a broken meter.
//!
//! Everything else is Zen with a different base URL and a different models.dev id
//! (`opencode-go` rather than `opencode`), which is the whole point of the shared
//! adapter.

use wp_types::ProviderName;

use crate::adapter::Adapter;
use crate::providers::openai_like::{OpenAiLike, OpenAiLikeOptions};
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderEndpoint, ProviderSpec, QuotaSource,
};

/// The spec.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::OpencodeGo,
        label: "OpenCode Go".to_owned(),
        models_dev_id: Some("opencode-go".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://opencode.ai/zen/go/v1".to_owned()),
        endpoints: vec![ProviderEndpoint::new(
            "OpenCode Go",
            "https://opencode.ai/zen/go/v1",
        )],
        models_url: Some("https://opencode.ai/zen/go/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: Some(QuotaSource::OpencodeGo),
        capabilities: ProviderCapabilities::new(true, true, true),
    }
}

/// The shared adapter, with the session headers on.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::OpencodeGo,
            default_endpoint: "https://opencode.ai/zen/go/v1",
            stream_usage: true,
            opencode: true,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}

