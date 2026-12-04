//! OpenAI's platform API: the reference OpenAI-compatible provider.
//!
//! The only provider whose default is the SDK's own default in TS ("`null` means
//! let the SDK pick"). Here it is stated, because a `None` default would make the
//! endpoint a `reqwest`-level panic rather than a 404.

use wp_types::ProviderName;

use crate::adapter::Adapter;
use crate::providers::openai_like::{OpenAiLike, OpenAiLikeOptions};
use crate::registry::Env;
use crate::spec::{
    CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderEndpoint, ProviderSpec,
};

/// The spec, exactly as the TS one declares it.
pub fn spec() -> ProviderSpec {
    ProviderSpec {
        id: ProviderName::Openai,
        label: "OpenAI".to_owned(),
        models_dev_id: Some("openai".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://api.openai.com/v1".to_owned()),
        endpoints: vec![ProviderEndpoint::new("OpenAI", "https://api.openai.com/v1")],
        models_url: Some("https://api.openai.com/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(true, true, true),
    }
}

/// The adapter: the shared OpenAI-compatible one, with every knob on.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::Openai,
            default_endpoint: "https://api.openai.com/v1",
            stream_usage: true,
            opencode: false,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}
