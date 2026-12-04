//! The cache key, and the four rules that decide whether a request has one.
//!
//! Ported from `services/prompt-cache.ts` (`cacheKeyFor`, `promptTextFor`).
//!
//! ## Only a deterministic request is cacheable
//!
//! The rule is narrow on purpose:
//!
//! - **An explicit `temperature: 0`.** Not "unset": an absent temperature is the
//!   provider's default, which is not 0 for any provider here, and treating "unset" as
//!   deterministic would cache creative answers. This is why the check is against
//!   `Some(0.0)` and not `unwrap_or(0.0)`.
//! - **No `mcp`, no `mcp_servers`, no `web_search`.** The agent loop can execute tools
//!   whose effects are not a function of the prompt, and a cached tool execution is
//!   worse than a cache miss.
//!
//! Everything else is a request whose answer is *supposed* to vary; serving it from a
//! cache would be a bug that looks like a feature working.
//!
//! ## The key is a hash of a canonical projection
//!
//! Not the raw body. Field order, whitespace, and keys the request happens to carry (a
//! `stream` flag, a `user` field) must not change which request it is, or the hit rate
//! would depend on the client's serialiser. Every sampling parameter and the tool
//! definitions **are** in the projection: changing any of them is a different request.
//! That is the safe direction — a key that is too specific costs a miss, and one that is
//! too loose returns an answer to a question that was not asked.

use serde_json::{json, Value};
use wp_types::{ChatRequest, MessageContent};

/// The cache's configuration, from `PROMPT_CACHE` and its companions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CachePolicy {
    /// Master switch. Off means no lookup and no store.
    pub enabled: bool,
    /// How long an entry stays servable.
    pub ttl_ms: u64,
    /// So an unbounded cache cannot become the largest table in the database.
    pub max_entries: usize,
}

/// The default TTL: one hour.
pub const DEFAULT_TTL_MS: u64 = 3_600_000;

/// The default entry cap.
pub const DEFAULT_MAX_ENTRIES: usize = 2_000;

impl Default for CachePolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            ttl_ms: DEFAULT_TTL_MS,
            max_entries: DEFAULT_MAX_ENTRIES,
        }
    }
}

impl CachePolicy {
    /// A cache that is switched off.
    pub const fn disabled() -> Self {
        Self {
            enabled: false,
            ttl_ms: DEFAULT_TTL_MS,
            max_entries: DEFAULT_MAX_ENTRIES,
        }
    }
}

/// The cache key, or `None` when the request must not be cached.
pub fn cache_key_for(policy: &CachePolicy, request: &ChatRequest) -> Option<String> {
    if !policy.enabled {
        return None;
    }
    // Only an EXPLICIT zero.
    if request.temperature != Some(0.0) {
        return None;
    }
    // The agent loop can run tools; their side effects are not a function of the prompt.
    if request.mcp == Some(true) {
        return None;
    }
    if request.mcp_servers.as_deref().is_some_and(|slugs| !slugs.is_empty()) {
        return None;
    }
    if request.web_search == Some(true) {
        return None;
    }
    let serialised = serde_json::to_string(&projection(request)).ok()?;
    Some(wp_core::sha256_hex(&serialised))
}

/// The canonical projection the key hashes.
///
/// Field order is fixed by construction (a JSON object built in source order), and every
/// field is present with an explicit `null` for "not set", so a client that omits a key
/// and one that sends `null` agree.
pub fn projection(request: &ChatRequest) -> Value {
    let messages: Vec<Value> = request
        .messages
        .iter()
        .map(|message| {
            json!({
                "role": message.role,
                "content": content_projection(&message.content),
                "name": message.name,
                "toolCallId": message.tool_call_id,
                "toolCalls": message.tool_calls.as_ref().map(|calls| calls.iter().map(|call| json!({
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                })).collect::<Vec<_>>()),
            })
        })
        .collect();
    json!({
        "model": request.model,
        "messages": messages,
        "maxTokens": request.max_tokens,
        "topP": request.top_p,
        "stop": request.stop,
        "seed": request.seed,
        "frequencyPenalty": request.frequency_penalty,
        "presencePenalty": request.presence_penalty,
        "tools": request.tools.as_ref().map(|tools| tools.iter().map(|tool| json!({
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        })).collect::<Vec<_>>()),
        "toolChoice": request.tool_choice,
    })
}

/// Content, as the projection stores it.
///
/// A text body stays a string and a multimodal body is its serialized parts, matching the
/// TS: a client that sends the same words as one string and as one text part produces two
/// keys, which costs a miss and never a wrong answer.
fn content_projection(content: &MessageContent) -> Value {
    match content {
        MessageContent::Text(text) => Value::String(text.clone()),
        MessageContent::Parts(parts) => serde_json::to_value(parts).unwrap_or(Value::Null),
    }
}

/// The text kept for display as an entry's prompt preview.
///
/// The conversation minus the scaffolding the client sends alongside it: only `user` and
/// `system` turns, because an assistant turn or a tool result is not what was asked.
pub fn prompt_text_for(request: &ChatRequest) -> String {
    request
        .messages
        .iter()
        .filter(|message| {
            matches!(
                message.role,
                wp_types::MessageRole::User | wp_types::MessageRole::System
            )
        })
        .map(|message| match &message.content {
            MessageContent::Text(text) => text.clone(),
            MessageContent::Parts(parts) => serde_json::to_string(parts).unwrap_or_default(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::{Message, MessageRole, ToolDefinition};

    fn request() -> ChatRequest {
        ChatRequest {
            model: "gpt-4o".into(),
            messages: vec![Message {
                role: MessageRole::User,
                content: MessageContent::Text("what is 2+2".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            temperature: Some(0.0),
            ..ChatRequest::default()
        }
    }

    /// **The invariant, part one.** Only an explicit `temperature: 0` is cacheable, and a
    /// change to any sampling parameter or tool definition is a different request.
    #[test]
    fn only_an_explicit_zero_is_cacheable_and_the_key_covers_the_whole_request() {
        let policy = CachePolicy::default();
        let base = cache_key_for(&policy, &request()).expect("deterministic");

        let mut unset = request();
        unset.temperature = None;
        assert_eq!(cache_key_for(&policy, &unset), None, "unset is the provider default");

        let mut warm = request();
        warm.temperature = Some(0.7);
        assert_eq!(cache_key_for(&policy, &warm), None);

        let mut longer = request();
        longer.max_tokens = Some(64);
        assert_ne!(cache_key_for(&policy, &longer), Some(base.clone()));

        let mut seeded = request();
        seeded.seed = Some(7);
        assert_ne!(cache_key_for(&policy, &seeded), Some(base.clone()));

        let mut tooled = request();
        tooled.tools = Some(vec![ToolDefinition {
            name: "read".into(),
            description: None,
            parameters: None,
        }]);
        assert_ne!(cache_key_for(&policy, &tooled), Some(base.clone()));

        // An identical request hashes identically, or nothing would ever hit.
        assert_eq!(cache_key_for(&policy, &request()), Some(base));
    }

    /// **The invariant, part two.** `mcp`, `mcp_servers` and `web_search` are never
    /// cached: their answers depend on what a tool did, not on what the prompt said.
    #[test]
    fn an_agent_or_search_request_is_never_cached() {
        let policy = CachePolicy::default();
        let mut mcp = request();
        mcp.mcp = Some(true);
        assert_eq!(cache_key_for(&policy, &mcp), None);

        let mut servers = request();
        servers.mcp_servers = Some(vec!["files".into()]);
        assert_eq!(cache_key_for(&policy, &servers), None);

        let mut search = request();
        search.web_search = Some(true);
        assert_eq!(cache_key_for(&policy, &search), None);

        // An empty server list is not an opt-in, and `false` is not either.
        let mut empty = request();
        empty.mcp_servers = Some(Vec::new());
        empty.mcp = Some(false);
        empty.web_search = Some(false);
        assert!(cache_key_for(&policy, &empty).is_some());

        assert_eq!(cache_key_for(&CachePolicy::disabled(), &request()), None);
    }

    /// The display text is the askable turns only, joined by newlines.
    #[test]
    fn the_prompt_text_is_the_user_and_system_turns() {
        let mut request = request();
        request.messages.insert(
            0,
            Message {
                role: MessageRole::System,
                content: MessageContent::Text("be brief".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
        );
        request.messages.push(Message {
            role: MessageRole::Assistant,
            content: MessageContent::Text("4".into()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
        assert_eq!(prompt_text_for(&request), "be brief\nwhat is 2+2");
    }
}
