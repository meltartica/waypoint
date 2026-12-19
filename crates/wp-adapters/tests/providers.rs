//! Provider request-shape invariants: Codex, Copilot, Google, and the catalogue rule.
//!
//! Every assertion here is about the bytes that leave the process, which is why the
//! transport is a recorder. Each of these traps is silent in production: the request
//! succeeds with a 200 and the answer is subtly wrong.

mod support;

use std::sync::Arc;

use support::{account, env, FakeOAuth, FakeTransport, FrozenClock};

use wp_adapters::{build_registry, AdapterContext, Env, ProviderName};
use wp_types::{ChatRequest, Message, MessageContent, MessageRole, ToolDefinition};

fn codex_request() -> ChatRequest {
    ChatRequest {
        model: "gpt-5-codex".to_owned(),
        messages: vec![
            Message {
                role: MessageRole::System,
                content: MessageContent::Text("be terse".to_owned()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            Message {
                role: MessageRole::User,
                content: MessageContent::Text("search please".to_owned()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
        ],
        tools: Some(vec![ToolDefinition {
            name: "search".to_owned(),
            description: Some("look things up".to_owned()),
            parameters: None,
        }]),
        ..ChatRequest::default()
    }
}

/// The SSE a Codex call produces when the model calls one tool.
fn codex_sse() -> Vec<String> {
    vec![
        "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"call_id\":\"call_1\",\"name\":\"search\",\"arguments\":\"\"}}\n\n".to_owned(),
        "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"delta\":\"{\\\"q\\\":\\\"x\\\"}\"}\n\n".to_owned(),
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5-codex\",\"usage\":{\"input_tokens\":3,\"output_tokens\":2,\"total_tokens\":5},\"output\":[{\"type\":\"function_call\",\"call_id\":\"call_1\",\"name\":\"search\",\"arguments\":\"{\\\"q\\\":\\\"x\\\"}\"}]}}\n\n".to_owned(),
    ]
}

/// Trap 25: `client_version` is a required QUERY PARAMETER, and omitting it answers a
/// 400 that reads like an auth failure.
///
/// Trap 26: tool definitions use the FLAT Responses shape; the nested shape is accepted
/// as a tool with no name, so the model is offered a tool it cannot call.
///
/// Trap 27: `reasoning: {summary:"auto"}` is what makes summary frames appear, and it may
/// only be sent on the ChatGPT session path.
#[tokio::test]
async fn codex_sends_client_version_flat_tools_and_a_reasoning_summary() {
    let http = Arc::new(FakeTransport::new());
    http.push_stream(&codex_sse());
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::Codex).expect("codex");

    let mut session = account("a", ProviderName::Codex);
    // A ChatGPT session token, not an API key: that is what selects the identity path.
    session.access_token = Some("chatgpt.jwt.token".to_owned());
    session.api_key = None;

    let request = codex_request();
    let context = AdapterContext::new();
    let response = adapter.chat(&request, &session, &context).await.unwrap();

    let sent = http.last();
    assert!(
        sent.url.contains("client_version="),
        "client_version must be a query parameter: {}",
        sent.url
    );
    let body: serde_json::Value = serde_json::from_str(&sent.body_text().unwrap()).unwrap();
    assert_eq!(body["tools"][0]["name"], "search");
    assert!(
        body["tools"][0].get("function").is_none(),
        "the nested Chat-Completions shape would be a tool with no name: {}",
        body["tools"][0]
    );
    assert_eq!(body["reasoning"]["summary"], "auto");
    assert_eq!(body["store"], false);
    // trap 27's other half: the ChatGPT backend rejects `max_output_tokens` outright.
    assert!(body.get("max_output_tokens").is_none());

    // A call was made, so the finish reason must say so or the agent loop is a no-op.
    assert_eq!(response.finish_reason, wp_types::FinishReason::ToolCalls);
    let calls = response.tool_calls.expect("the call must survive the buffered path");
    assert_eq!(calls[0].name, "search");
    assert_eq!(calls[0].arguments, "{\"q\":\"x\"}");
    assert_eq!(response.usage.total_tokens, 5);
}

/// The other half of trap 27: an API-key account reaches the platform API, which rejects
/// `reasoning` on a non-reasoning model and *does* accept `max_output_tokens`.
#[tokio::test]
async fn codex_api_key_accounts_take_the_platform_path_without_reasoning() {
    let http = Arc::new(FakeTransport::new());
    http.push_stream(&["data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\",\"model\":\"gpt-4o\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2},\"output\":[]}}\n\n".to_owned()]);
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::Codex).expect("codex");

    let mut keyed = account("b", ProviderName::Codex);
    keyed.access_token = None;

    let mut request = codex_request();
    request.max_tokens = Some(64);
    adapter
        .chat(&request, &keyed, &AdapterContext::new())
        .await
        .unwrap();

    let sent = http.last();
    assert!(!sent.url.contains("client_version="), "{}", sent.url);
    assert!(sent.url.ends_with("/responses"), "{}", sent.url);
    let body: serde_json::Value = serde_json::from_str(&sent.body_text().unwrap()).unwrap();
    assert!(body.get("reasoning").is_none());
    assert_eq!(body["max_output_tokens"], 64);
    // The ChatGPT identity headers must not follow an API key.
    assert!(wp_adapters::headers::get(&sent.headers, "originator").is_none());
}

/// Trap 29: the GitHub token is NOT the inference credential. A short-lived Copilot token
/// is minted per request, and `validate_config` exchanges too, so an account with no
/// subscription fails validation instead of looking healthy and 401ing at inference.
#[tokio::test]
async fn copilot_sends_the_minted_token_and_never_the_github_one() {
    let http = Arc::new(FakeTransport::new());
    http.push_json("{\"id\":\"x\",\"model\":\"gpt-4o\",\"choices\":[{\"message\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}");
    let oauth = Arc::new(FakeOAuth::minting("minted-copilot-token"));
    let env = Env {
        http: http.clone(),
        oauth: oauth.clone(),
        tokens: Arc::new(wp_adapters::oauth::NoTokenStore),
        clock: Arc::new(FrozenClock(1_800_000_000)),
        endpoints: Default::default(),
    };
    let registry = build_registry(env);
    let adapter = registry.adapter(ProviderName::GithubCopilot).expect("copilot");

    let mut copilot = account("c", ProviderName::GithubCopilot);
    copilot.api_key = None;
    copilot.access_token = Some("gho_github_oauth_token".to_owned());

    let response = adapter
        .chat(&codex_request(), &copilot, &AdapterContext::new())
        .await
        .unwrap();
    assert_eq!(response.content, "hi");

    let sent = http.last();
    let authorization = wp_adapters::headers::get(&sent.headers, "authorization").unwrap_or_default();
    assert_eq!(authorization, "Bearer minted-copilot-token");
    assert!(
        !authorization.contains("gho_github_oauth_token"),
        "the GitHub token is not the inference credential"
    );
    // The exchange really happened, with the stored GitHub token.
    assert_eq!(
        oauth.github_tokens.lock().unwrap().as_slice(),
        ["gho_github_oauth_token".to_owned()]
    );
    // And the editor identity travelled, because a bare Authorization is rejected.
    assert_eq!(
        wp_adapters::headers::get(&sent.headers, "Copilot-Integration-Id"),
        Some("vscode-chat")
    );

    // Validation exchanges instead of checking presence.
    assert!(adapter
        .validate_config(&copilot, &AdapterContext::new())
        .await
        .unwrap());
}

/// Trap 24, half one: the key goes in the query string and no `functionDeclarations` is
/// built, so a `tools` array would be silently ignored rather than honoured.
#[tokio::test]
async fn google_puts_the_key_in_the_query_and_builds_no_function_declarations() {
    let http = Arc::new(FakeTransport::new());
    http.push_json("{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"},{\"text\":\"thinking\",\"thought\":true}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":1,\"candidatesTokenCount\":2,\"totalTokenCount\":3}}");
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::Google).expect("google");

    let mut google = account("d", ProviderName::Google);
    google.api_key = Some("G-KEY".to_owned());
    let response = adapter
        .chat(&codex_request(), &google, &AdapterContext::new())
        .await
        .unwrap();

    let sent = http.last();
    assert!(
        sent.url.contains("key=G-KEY"),
        "the key must travel in the query string: {}",
        sent.url
    );
    assert!(
        sent.url.contains(":generateContent"),
        "{}",
        sent.url
    );
    let body: serde_json::Value = serde_json::from_str(&sent.body_text().unwrap()).unwrap();
    let rendered = body.to_string();
    assert!(!rendered.contains("functionDeclarations"), "{rendered}");
    assert!(!rendered.contains("\"tools\""), "{rendered}");
    assert_eq!(body["contents"][0]["role"], "user");
    // The thought part is reasoning, never the visible answer.
    assert_eq!(response.content, "hi");
}

/// The OpenCode session header is applied on the STREAM path too. The old adapter sent it
/// only from `chat()`, so every streamed request lost both the session id and the
/// account's custom headers.
#[tokio::test]
async fn opencode_sends_its_session_header_on_a_streamed_request() {
    use futures::StreamExt;
    let http = Arc::new(FakeTransport::new());
    http.push_stream(&["data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n".to_owned()]);
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::OpencodeZen).expect("zen");

    let request = codex_request();
    let context = AdapterContext::scoped("user-1");
    let zen = account("e", ProviderName::OpencodeZen);
    let mut events = adapter.stream(&request, &zen, &context);
    while events.next().await.is_some() {}

    let sent = http.last();
    assert!(
        wp_adapters::headers::get(&sent.headers, "x-opencode-session").is_some(),
        "the stream path must carry the session id"
    );
    assert_eq!(
        wp_adapters::headers::get(&sent.headers, "user-agent"),
        Some("opencode/latest/2.6.4/desktop")
    );
    assert_eq!(
        wp_adapters::headers::get(&sent.headers, "x-opencode-client"),
        Some("desktop")
    );
    assert_eq!(
        wp_adapters::headers::get(&sent.headers, "x-opencode-project"),
        Some("global")
    );
    let session = wp_adapters::headers::get(&sent.headers, "x-opencode-session").expect("session");
    assert_eq!(wp_adapters::headers::get(&sent.headers, "x-opencode-session-id"), Some(session));
    assert_eq!(wp_adapters::headers::get(&sent.headers, "x-session-affinity"), Some(session));
    assert_eq!(wp_adapters::headers::get(&sent.headers, "x-session-id"), Some(session));
    assert_eq!(sent.url, "https://opencode.ai/zen/v1/chat/completions");
}

#[tokio::test]
async fn opencode_zen_free_models_use_the_public_key_and_full_client_headers() {
    use futures::StreamExt;
    let http = Arc::new(FakeTransport::new());
    http.push_stream(&["data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n".to_owned()]);
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::OpencodeZen).expect("zen");
    let mut request = codex_request();
    request.model = "deepseek-v4.1-flash-free".to_owned();
    let mut zen = account("e", ProviderName::OpencodeZen);
    zen.api_key = None;
    zen.access_token = None;
    zen.org_id = Some("wrk_test".to_owned());
    let context = AdapterContext::scoped("user-1");
    let mut events = adapter.stream(&request, &zen, &context);
    while events.next().await.is_some() {}
    let sent = http.last();
    assert_eq!(wp_adapters::headers::get(&sent.headers, "authorization"), Some("Bearer public"));
    assert_eq!(wp_adapters::headers::get(&sent.headers, "accept"), Some("*/*"));
    assert_eq!(wp_adapters::headers::get(&sent.headers, "x-opencode-org-id"), Some("wrk_test"));
}

/// Invariant 10: a provider's `/models` is a catalogue, not an entitlement list.
///
/// Copilot's payload is a **bare array**, and only rows the owner explicitly disabled are
/// dropped. An absent entitlement signal is not evidence either way: of 56 listed models only
/// the `gpt-4o` family actually served, and both `enabled` rows and rows with no policy
/// answered 400.
#[test]
fn a_catalogue_is_not_an_entitlement_list() {
    let payload: serde_json::Value = serde_json::from_str(
        r#"[
            {"id":"gpt-4o","policy":{"state":"enabled"}},
            {"id":"not-opted-in","policy":{"state":"disabled"}},
            {"id":"no-policy"},
            {"id":"embedder","capabilities":{"type":"embeddings"}}
        ]"#,
    )
    .unwrap();
    let listed = wp_adapters::providers::github_copilot::models_from_catalogue(&payload);
    let ids: Vec<&str> = listed.iter().map(|model| model.id.as_str()).collect();
    assert_eq!(ids, vec!["gpt-4o", "no-policy"]);

    // Trap 27's envelope: Codex lists under `models`, and the routable id is `slug`.
    // Reading `data[].id` yields an empty array with HTTP 200 — "Synced 0 models".
    let codex: serde_json::Value =
        serde_json::from_str(r#"{"models":[{"slug":"gpt-5-codex"},{"slug":"gpt-5"}]}"#).unwrap();
    let listed = wp_adapters::providers::codex::models_from_catalogue(&codex);
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, "gpt-5-codex");
}

/// A sentinel endpoint (`api`/`web`) selects a variant, not a host: using it as a base URL
/// would send the request to a host named `api`.
#[tokio::test]
async fn a_sentinel_endpoint_never_becomes_a_base_url() {
    let http = Arc::new(FakeTransport::new());
    http.push_json("{\"id\":\"x\",\"model\":\"deepseek-chat\",\"choices\":[{\"message\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{}}");
    let registry = build_registry(env(http.clone()));
    let adapter = registry.adapter(ProviderName::Deepseek).expect("deepseek");
    let mut deepseek = account("f", ProviderName::Deepseek);
    deepseek.endpoint = Some("api".to_owned());
    adapter
        .chat(&codex_request(), &deepseek, &AdapterContext::new())
        .await
        .unwrap();
    let sent = http.last();
    assert_eq!(sent.url, "https://api.deepseek.com/v1/chat/completions");
}

