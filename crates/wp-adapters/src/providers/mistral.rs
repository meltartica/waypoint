//! Mistral: text only, no `stream_options`.
//!
//! A declarative spec plus the shared adapter. `tools` is off because the gateway's
//! tool loop is exercised through providers that accept it, and an unrecognised body
//! field is a needless way to earn a 400. `vision` is off because Mistral serves
//! text and would reject an `image_url` part outright — note the gateway also gates
//! images on the *model's* own capability, so this is the second line of defence.
//!
//! Its catalogue over-advertises: 46 listed models against 35 in models.dev. That is
//! AGENTS.md trap 24 and not a bug to chase; the Test button is the truthful check.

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
        id: ProviderName::Mistral,
        label: "Mistral AI".to_owned(),
        models_dev_id: Some("mistral".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://api.mistral.ai/v1".to_owned()),
        endpoints: vec![ProviderEndpoint::new("Mistral", "https://api.mistral.ai/v1")],
        models_url: Some("https://api.mistral.ai/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(false, false, false),
    }
}

/// The shared adapter, with everything optional switched off.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::Mistral,
            default_endpoint: "https://api.mistral.ai/v1",
            stream_usage: false,
            opencode: false,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}
