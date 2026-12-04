//! Xiaomi MiMo: two hosts, one spec.
//!
//! The adapter's default is `api.xiaomi.com` while every endpoint an operator can
//! pick lives on `api.xiaomimimo.com`. Both are recorded deliberately: the adapter
//! fallback is what an account with no stored endpoint used before, and changing it
//! would silently move existing accounts to a host they were not configured for.
//! This is why `modelsUrl` is declared rather than derived from `defaultEndpoint`.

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
        id: ProviderName::XiaomiMimo,
        label: "Xiaomi MiMo".to_owned(),
        models_dev_id: Some("xiaomi".to_owned()),
        credential: CredentialKind::ApiKey,
        default_endpoint: Some("https://api.xiaomi.com/v1".to_owned()),
        endpoints: vec![
            ProviderEndpoint::new("API", "https://api.xiaomimimo.com/v1"),
            ProviderEndpoint::new("Token Plan (Singapore)", "https://token-plan-sgp.xiaomimimo.com/v1"),
            ProviderEndpoint::new("Token Plan (China)", "https://token-plan-cn.xiaomimimo.com/v1"),
            ProviderEndpoint::new("Token Plan (Europe)", "https://token-plan-ams.xiaomimimo.com/v1"),
        ],
        models_url: Some("https://api.xiaomimimo.com/v1/models".to_owned()),
        discovery: DiscoveryKind::Bearer { path: None },
        quota: None,
        capabilities: ProviderCapabilities::new(false, true, false),
    }
}

/// The shared adapter, with the fallback endpoint the existing accounts rely on.
pub fn adapter(env: &Env) -> Box<dyn Adapter> {
    Box::new(OpenAiLike::new(
        OpenAiLikeOptions {
            provider: ProviderName::XiaomiMimo,
            default_endpoint: "https://api.xiaomi.com/v1",
            stream_usage: false,
            opencode: false,
        },
        env.http.clone(),
        env.clock.clone(),
    ))
}
