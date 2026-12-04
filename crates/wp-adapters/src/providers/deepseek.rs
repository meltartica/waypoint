//! DeepSeek's platform API.
//!
//! A declarative spec plus the shared adapter. The one thing that is not a URL is
//! the endpoint table: `api` and `web` are **sentinels**, and `web` does not select
//! a host — it selects [`crate::providers::deepseek_web`] instead, which the
//! dashboard rewrites the provider for. [`crate::spec::is_sentinel`] is what stops
//! a stored `"api"` from becoming a request to a host called `api`.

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
        id: ProviderName::Deepseek,
        label: "DeepSeek".to_owned(),
        models_dev_id: Some("deepseek".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://api.deepseek.com/v1".to_owned()),
        endpoints: vec![
            ProviderEndpoint::new("API", "api"),
            ProviderEndpoint::new("Web", "web"),
        ],
        models_url: Some("https://api.deepseek.com/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(true, true, true),
    }
}

/// The shared adapter.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::Deepseek,
            default_endpoint: "https://api.deepseek.com/v1",
            stream_usage: true,
            opencode: false,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}
