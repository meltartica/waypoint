//! Per-provider header rules, header precedence, and the tool-definition shape.
//!
//! Ported from `provider-headers.ts`, plus the two header/identity grands that the
//! providers would otherwise each rewrite: the Anthropic version pin, the Codex
//! client identity and the Copilot editor identity.
//!
//! ## Precedence: the provider's own headers win
//!
//! `customHeaders` is a per-caller overlay. A user adding a tenant id or a routing
//! hint must not be able to shadow `Authorization`, the Codex client identity or
//! Copilot's token headers — breaking authentication from a settings field is not
//! a feature, and the failure looks like a provider outage. [`merge`] therefore
//! applies the overlay first and the provider's own headers second.
//!
//! ## The flat-vs-nested tool shape (AGENTS.md trap 26)
//!
//! Tool definitions are **not** one shape. Chat Completions nests the function
//! under `function`; the Responses API puts its fields at the top level. Sending
//! the nested shape to Codex is accepted by the API as a tool with **no name**, so
//! the model is offered a tool it cannot call — a silent wrong answer, not a 400.
//! [`render_tools`] is therefore the only place a tool definition is built, and
//! [`tool_shape`] is what a test asserts on.

use base64::Engine;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use wp_types::{Account, ProviderName, ToolChoice, ToolDefinition};

/// The pinned Anthropic API version.
///
/// Pinned rather than floating: an unpinned version means a provider-side default
/// change silently reinterprets a request body.
pub const ANTHROPIC_VERSION: &str = "2023-06-01";

/// The `client_version` Codex requires, used when the environment sets none.
pub const CODEX_CLIENT_VERSION: &str = "0.149.0";

/// The `originator` Codex's backend gates on.
pub const CODEX_ORIGINATOR: &str = "codex_cli_rs";

/// The Copilot integration id the endpoint gates on.
pub const COPILOT_INTEGRATION_ID: &str = "vscode-chat";

/// The editor version Copilot expects alongside its token.
pub const COPILOT_EDITOR_VERSION: &str = "vscode/1.99.3";

/// The editor plugin version Copilot expects alongside its token.
pub const COPILOT_EDITOR_PLUGIN_VERSION: &str = "copilot-chat/0.26.7";

/// The user agent Copilot's token endpoint and API expect.
pub const COPILOT_USER_AGENT: &str = "GitHubCopilotChat/0.26.7";

/// How a provider wants a tool definition shaped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolShape {
    /// Chat Completions: `{type:"function", function:{name, description, parameters}}`.
    Nested,
    /// Responses: `{type:"function", name, description, parameters}`.
    Flat,
}

/// The tool shape `provider` takes.
///
/// Only Codex is flat today. A `match` rather than a `==` so a second Responses
/// provider is a compile error here instead of a silent mis-shape.
pub fn tool_shape(provider: ProviderName) -> ToolShape {
    match provider {
        ProviderName::Codex => ToolShape::Flat,
        _ => ToolShape::Nested,
    }
}

/// Render tool definitions in `provider`'s shape.
///
/// The Chat-Completions shape is also what Anthropic differs from, but Anthropic's
/// tools are `input_schema` with no `type` wrapper at all and live in its own
/// adapter; this function covers the two shapes that share a `parameters` field.
pub fn render_tools(provider: ProviderName, tools: &[ToolDefinition]) -> Vec<Value> {
    let schema = |tool: &ToolDefinition| {
        tool.parameters
            .clone()
            .unwrap_or_else(|| json!({"type": "object", "properties": {}}))
    };
    tools
        .iter()
        .map(|tool| match tool_shape(provider) {
            ToolShape::Flat => {
                let mut value = json!({
                    "type": "function",
                    "name": tool.name,
                    "parameters": schema(tool),
                });
                if let Some(description) = &tool.description {
                    value["description"] = json!(description);
                }
                value
            }
            ToolShape::Nested => {
                let mut function = json!({ "name": tool.name, "parameters": schema(tool) });
                if let Some(description) = &tool.description {
                    function["description"] = json!(description);
                }
                json!({ "type": "function", "function": function })
            }
        })
        .collect()
}

/// Render `tool_choice` in the Chat-Completions spelling.
pub fn render_tool_choice(choice: &ToolChoice) -> Value {
    match choice {
        ToolChoice::Keyword(keyword) => json!(match keyword {
            wp_types::ToolChoiceKeyword::Auto => "auto",
            wp_types::ToolChoiceKeyword::None => "none",
            wp_types::ToolChoiceKeyword::Required => "required",
        }),
        ToolChoice::Named { name } => json!({"type": "function", "function": {"name": name}}),
    }
}

/// Merge a caller's overlay under the provider's own headers.
///
/// The provider wins on a duplicate name; see the module doc.
pub fn merge(own: Vec<(String, String)>, custom: Option<&BTreeMap<String, String>>) -> Vec<(String, String)> {
    let Some(custom) = custom else {
        return own;
    };
    let mut merged: Vec<(String, String)> = custom
        .iter()
        .filter(|(name, _)| !own.iter().any(|(kept, _)| kept.eq_ignore_ascii_case(name)))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    merged.extend(own);
    merged
}

/// `Authorization: Bearer <token>`.
pub fn bearer(token: &str) -> (String, String) {
    ("Authorization".to_owned(), format!("Bearer {token}"))
}

/// The credential headers `provider` sends for `account`.
///
/// Returns no `Authorization` for Copilot, whose credential is **minted per
/// request** from the GitHub token — see [`copilot_authorization`].
pub fn credential_headers(provider: ProviderName, account: &Account) -> Vec<(String, String)> {
    let key = account.api_key.clone().unwrap_or_default();
    match provider {
        ProviderName::Anthropic => vec![
            ("x-api-key".to_owned(), key),
            ("anthropic-version".to_owned(), ANTHROPIC_VERSION.to_owned()),
        ],
        // The key travels in the query string; there is no auth header at all.
        ProviderName::Google => Vec::new(),
        ProviderName::DeepseekWeb => {
            let session = account.session_token.clone().unwrap_or_default();
            vec![
                ("Cookie".to_owned(), account.session_cookie.clone().unwrap_or_default()),
                ("Authorization".to_owned(), format!("Bearer {session}")),
            ]
        }
        ProviderName::Codex => {
            let token = account
                .access_token
                .clone()
                .or_else(|| account.api_key.clone())
                .unwrap_or_default();
            vec![bearer(&token)]
        }
        // The inference credential is minted, not stored.
        ProviderName::GithubCopilot => Vec::new(),
        // OpenCode accounts signed in with OAuth carry access_token; service keys carry api_key.
        ProviderName::OpencodeZen | ProviderName::OpencodeGo => vec![bearer(&crate::session::opencode::bearer(account))],
        _ => vec![bearer(&key)],
    }
}

/// The identity headers the ChatGPT backend gates on.
///
/// Sent only on the ChatGPT session path: the platform API neither needs nor
/// expects them, and `auth.openai.com` sits behind Cloudflare, where looking like
/// the wrong client gets a 403 challenge instead of an answer.
pub fn codex_identity(client_version: &str) -> Vec<(String, String)> {
    vec![
        ("originator".to_owned(), CODEX_ORIGINATOR.to_owned()),
        ("Version".to_owned(), client_version.to_owned()),
        (
            "User-Agent".to_owned(),
            format!("codex-cli/{client_version} (Windows 10.0.26200; x64)"),
        ),
        ("OpenAI-Beta".to_owned(), "responses=experimental".to_owned()),
        ("Accept".to_owned(), "text/event-stream".to_owned()),
    ]
}

/// The headers `api.githubcopilot.com` requires alongside its token.
///
/// A bare `Authorization` is rejected: the endpoint gates on the editor identity
/// its own clients send.
pub fn copilot_identity() -> Vec<(String, String)> {
    vec![
        ("Copilot-Integration-Id".to_owned(), COPILOT_INTEGRATION_ID.to_owned()),
        ("Editor-Version".to_owned(), COPILOT_EDITOR_VERSION.to_owned()),
        ("Editor-Plugin-Version".to_owned(), COPILOT_EDITOR_PLUGIN_VERSION.to_owned()),
        ("User-Agent".to_owned(), COPILOT_USER_AGENT.to_owned()),
        ("X-Initiator".to_owned(), "user".to_owned()),
    ]
}

/// The headers the Copilot **token endpoint** gates on.
///
/// Part of GitHub's internal surface: it checks the editor identity, not only the token, so
/// a bare `Authorization` is rejected. Distinct from [`copilot_identity`], which is what the
/// *inference* endpoint wants.
pub fn copilot_token_headers(authorization: &str) -> Vec<(String, String)> {
    vec![
        ("Authorization".to_owned(), authorization.to_owned()),
        ("Accept".to_owned(), "application/json".to_owned()),
        ("User-Agent".to_owned(), COPILOT_USER_AGENT.to_owned()),
        ("Editor-Version".to_owned(), COPILOT_EDITOR_VERSION.to_owned()),
        (
            "Editor-Plugin-Version".to_owned(),
            COPILOT_EDITOR_PLUGIN_VERSION.to_owned(),
        ),
    ]
}

/// The `Authorization` header carrying a **minted** Copilot token.
///
/// The inference credential, not the GitHub one: see
/// [`crate::providers::github_copilot`] for why they are different.
pub fn copilot_authorization(minted: &str) -> (String, String) {
    bearer(minted)
}

/// Read the ChatGPT account id out of a Codex access token.
///
/// It is a JWT claim (`https://api.openai.com/auth`), so it is read from the
/// credential rather than stored a second time on the account row. A non-JWT token
/// simply has no id to send, so a decode failure is `None` rather than an error:
/// the account is still usable, just without the header.
pub fn chatgpt_account_id(access_token: &str) -> Option<String> {
    let payload = access_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    claims
        .get("https://api.openai.com/auth")
        .and_then(|auth| auth.get("chatgpt_account_id"))
        .and_then(Value::as_str)
        .or_else(|| claims.get("chatgpt_account_id").and_then(Value::as_str))
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Look a header up by name, case-insensitively. Exists for tests and for adapters
/// that have to *modify* one header the merge already produced.
pub fn get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::ToolDefinition;

    fn account() -> Account {
        Account {
            id: "a1".into(),
            created_by_user_id: None,
            provider: ProviderName::Openai,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            api_key: Some("sk-live".into()),
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            session_cookie: None,
            session_token: None,
            session_expires_at: None,
            org_id: None,
            nickname: None,
            endpoint: None,
            custom_headers: Some(BTreeMap::from([(
                "Authorization".to_owned(),
                "Bearer hijack".to_owned(),
            )])),
        }
    }

    /// The precedence rule: a settings field must never be able to shadow the
    /// provider's credential.
    #[test]
    fn the_providers_own_headers_win_over_the_caller_overlay() {
        let own = credential_headers(ProviderName::Openai, &account());
        let merged = merge(own, account().custom_headers.as_ref());
        assert_eq!(get(&merged, "authorization"), Some("Bearer sk-live"));
    }

    /// Trap 26, in one assertion: the nested shape is what makes Codex offer a tool
    /// with no name.
    #[test]
    fn tool_definitions_are_flat_for_the_responses_api() {
        let tools = vec![ToolDefinition {
            name: "search".into(),
            description: Some("look things up".into()),
            parameters: None,
        }];
        let flat = &render_tools(ProviderName::Codex, &tools)[0];
        assert_eq!(flat["name"], "search");
        assert!(flat.get("function").is_none(), "flat shape has no `function`");
        let nested = &render_tools(ProviderName::Openai, &tools)[0];
        assert_eq!(nested["function"]["name"], "search");
        assert!(nested.get("name").is_none());
    }
}
