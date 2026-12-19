//! The four dialects a provider spells "here is my key" in, plus the two that are not a URL.

use wp_types::ProviderName;

use super::*;

/// A plain bearer provider sends its key to its own catalogue.
#[test]
fn an_api_key_provider_sends_its_key_to_the_catalogue() {
    let harness = Harness::answering(200, r#"{"data":[{"id":"gpt-4o"}]}"#);
    let found = harness.fetch(ProviderName::Openai, &account(ProviderName::Openai)).expect("a catalogue");

    assert_eq!(found.models, vec!["gpt-4o".to_owned()]);
    let request = harness.transport.only();
    assert_eq!(request.url, "https://api.openai.com/v1/models");
    assert_eq!(request.headers.iter().find(|(k, _)| k == "Authorization"), Some(&("Authorization".to_owned(), "Bearer key-1".to_owned())));
}

/// OpenCode Zen and Go list the models their own API key can serve; models.dev's
/// wider set must not be the only source.
#[test]
fn opencode_zen_and_go_ask_their_account_scoped_catalogue_with_bearer() {
    for (provider, expected) in [
        (ProviderName::OpencodeZen, "https://opencode.ai/zen/v1/models"),
        (ProviderName::OpencodeGo, "https://opencode.ai/zen/go/v1/models"),
    ] {
        let harness = Harness::answering(200, r#"{"data":[{"id":"glm-5-free"}]}"#);
        let found = harness.fetch(provider, &account(provider)).expect("a catalogue");
        assert_eq!(found.models, vec!["glm-5-free".to_owned()]);
        let request = harness.transport.only();
        assert_eq!(request.url, expected);
        assert_eq!(harness.transport.header("Authorization").as_deref(), Some("Bearer key-1"));
    }
}

/// An account endpoint replaces the base, and the version prefix is not doubled.
///
/// The TS version concatenated, so a mirror at `…/v1` asked for `/v1/v1/models` and the 404
/// read as a bad credential.
#[test]
fn an_account_endpoint_replaces_the_catalogue_base() {
    let harness = Harness::answering(200, r#"{"data":[{"id":"claude-3-7"}]}"#);
    let mut anthropic = account(ProviderName::Anthropic);
    anthropic.endpoint = Some("https://mirror.example/v1".to_owned());
    harness.fetch(ProviderName::Anthropic, &anthropic).expect("a catalogue");

    let url = harness.transport.only().url;
    assert_eq!(url, "https://mirror.example/v1/models");
    assert!(!url.contains("/v1/v1/"), "the version prefix was doubled: {url}");
}

/// A preset name is a sentinel, never a host.
#[test]
fn a_sentinel_endpoint_is_never_joined_as_a_host() {
    let harness = Harness::answering(200, r#"{"data":[{"id":"deepseek-chat"}]}"#);
    let mut deepseek = account(ProviderName::Deepseek);
    deepseek.endpoint = Some("api".to_owned());
    harness.fetch(ProviderName::Deepseek, &deepseek).expect("a catalogue");

    let url = harness.transport.only().url;
    assert!(url.starts_with("https://api.deepseek.com/"), "{url}");
    assert!(!url.starts_with("api/"), "the sentinel became a host: {url}");
}

/// The Google dialect puts the key in the query and sends no auth header.
#[test]
fn the_query_key_dialect_puts_the_key_in_the_url() {
    let harness = Harness::answering(200, r#"{"models":[{"name":"models/gemini-2.5-pro"}]}"#);
    let found = harness.fetch(ProviderName::Google, &account(ProviderName::Google)).expect("a catalogue");

    assert_eq!(found.models, vec!["gemini-2.5-pro".to_owned()], "the models/ prefix is stripped");
    let request = harness.transport.only();
    assert!(request.url.contains("key=key-1"), "{}", request.url);
    assert!(
        !request.headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("authorization")),
        "a query-key provider must not also send a bearer header"
    );
}

/// Copilot needs the minted token, never the GitHub one it was minted from.
#[test]
fn copilot_sends_a_minted_token_and_never_the_github_one() {
    let harness = Harness::answering(200, r#"[{"id":"gpt-4o","capabilities":{"type":"chat"}}]"#);
    let mut copilot = account(ProviderName::GithubCopilot);
    copilot.access_token = Some("github-oauth-token".to_owned());
    harness.fetch(ProviderName::GithubCopilot, &copilot).expect("a catalogue");

    let authorization = harness.transport.header("Authorization").expect("an authorization header");
    assert_eq!(authorization, "Bearer copilot-minted");
    assert_ne!(authorization, "Bearer github-oauth-token", "the GitHub token is not the inference credential");
    assert_eq!(harness.transport.header("Copilot-Integration-Id").as_deref(), Some(crate::headers::COPILOT_INTEGRATION_ID));
    assert_eq!(harness.oauth.calls(), 1);
}

/// A remembered token is reused, so two syncs a minute apart mint once.
#[test]
fn a_remembered_copilot_token_is_not_minted_twice() {
    let harness = Harness::answering(200, "[]");
    let mut copilot = account(ProviderName::GithubCopilot);
    copilot.access_token = Some("github-oauth-token".to_owned());

    for _ in 0..2 {
        let _ = harness.fetch(ProviderName::GithubCopilot, &copilot);
    }

    assert_eq!(harness.oauth.calls(), 1, "the second call must reuse the cached token");
    assert_eq!(harness.transport.requests().len(), 2);
}

/// Codex carries `client_version` as a query parameter, not only as a header.
#[test]
fn codex_sends_its_client_version_as_a_query_parameter() {
    let harness = Harness::answering(200, r#"{"models":[{"slug":"gpt-5-codex"}]}"#);
    let mut codex = account(ProviderName::Codex);
    codex.access_token = Some("session-token".to_owned());
    let found = harness.fetch(ProviderName::Codex, &codex).expect("a catalogue");

    assert_eq!(found.models, vec!["gpt-5-codex".to_owned()]);
    let request = harness.transport.only();
    assert!(request.url.contains("client_version=0.149.0"), "{}", request.url);
    assert_eq!(harness.transport.header("originator").as_deref(), Some(crate::headers::CODEX_ORIGINATOR));
    assert_eq!(
        harness.transport.header("Accept"),
        None,
        "a JSON GET must not advertise a stream: codex_identity sets Accept: text/event-stream"
    );
}

/// An API-key-only Codex account belongs to the platform catalogue.
#[test]
fn a_codex_api_key_uses_the_platform_catalogue() {
    let harness = Harness::answering(200, r#"{"data":[{"id":"gpt-4o"}]}"#);
    let codex = account(ProviderName::Codex);
    assert!(codex.access_token.is_none(), "the fixture must hold no session token");
    harness.fetch(ProviderName::Codex, &codex).expect("a catalogue");

    let request = harness.transport.only();
    assert_eq!(request.url, "https://api.openai.com/v1/models");
    assert!(!request.url.contains("client_version"), "the platform API rejects the parameter");
}
