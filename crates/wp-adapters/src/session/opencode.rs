//! The stable conversation id OpenCode's router needs.
//!
//! Ported from `packages/adapters/src/opencode-session.ts`.
//!
//! OpenCode asks clients to identify the conversation they belong to. Without it the
//! gateway cannot route efficiently or reuse a prompt cache, and the symptom is a
//! slower request rather than an error — which is why it went unnoticed.
//!
//! ## Why the id is derived and not generated
//!
//! It must be **the same for every turn of one conversation** and different between
//! conversations. So it is a digest of the conversation's stable prefix: the system
//! prompt plus the first user message. Appending turns never changes the prefix;
//! `scope` (the owning user) keeps two callers who happen to open with the same
//! sentence out of each other's session.
//!
//! `sha2` rather than a general digest crate, because it is already a workspace
//! dependency and the digest never leaves the process.

use sha2::{Digest, Sha256};
use wp_types::{content_to_text, ChatRequest, MessageRole};

/// The headers OpenCode Go/Zen greet with routing and limits.
pub const SESSION_HEADER: &str = "x-opencode-session";
/// The session identifier header the desktop client sends.
pub const SESSION_ID_HEADER: &str = "x-opencode-session-id";
/// The affinity header the desktop client sends alongside the session id.
pub const AFFINITY_HEADER: &str = "x-session-affinity";
/// The project header the desktop client sends.
pub const PROJECT_HEADER: &str = "x-opencode-project";
/// The workspace header inference uses when the account has an organization.
pub const ORG_HEADER: &str = "x-opencode-org-id";
/// Default project id for a client with no workspace project.
pub const PROJECT: &str = "global";
/// The client identity header OpenCode Go/Zen greet with routing and limits.
pub const CLIENT_HEADER: &str = "x-opencode-client";
/// The client kind sent beside that header.
pub const CLIENT: &str = "desktop";
/// The exact desktop client identity observed on OpenCode's own request path.
pub const USER_AGENT: &str = "opencode/latest/2.6.4/desktop";
/// The literal key the official client sends for free Zen models.
pub const PUBLIC_KEY: &str = "public";

/// Preferred inference credential: OAuth access token first, then service API key.
pub fn bearer(account: &wp_types::Account) -> String {
    account
        .access_token
        .clone()
        .or_else(|| account.api_key.clone())
        .unwrap_or_default()
}

/// Cheap classification matching the current OpenCode free-model names.
/// shortcut: suffix/known-list heuristic; if OpenCode adds a free model without
/// `-free` or a known id, read it from the price snapshot instead.
pub fn is_free_model(model: &str) -> bool {
    model.ends_with("-free") || model == "big-pickle" || model == "grok-code"
}

const BASE62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Derive the session id for a conversation.
///
/// `scope` should be the owning user id. An empty scope still produces a valid id;
/// it only means unrelated callers share a digest, which is why the adapter passes
/// one.
pub fn session_id(request: &ChatRequest, scope: &str) -> String {
    let system = first_text(request, MessageRole::System);
    let opening = first_text(request, MessageRole::User);
    let mut hasher = Sha256::new();
    // NUL separators: the three parts are otherwise concatenable in more than one
    // way, and two different conversations must not collide.
    hasher.update(scope.as_bytes());
    hasher.update([0]);
    hasher.update(system.as_bytes());
    hasher.update([0]);
    hasher.update(opening.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(12);
    for byte in &digest[..6] {
        hex.push_str(&format!("{byte:02x}"));
    }
    let random: String = digest[6..20]
        .iter()
        .map(|byte| BASE62[usize::from(byte % 62)] as char)
        .collect();
    format!("ses_{hex}{random}")
}

/// The headers every OpenCode chat request carries.
pub fn headers(session_id: &str, org_id: Option<&str>) -> Vec<(String, String)> {
    let mut out = vec![
        ("Accept".to_owned(), "*/*".to_owned()),
        ("User-Agent".to_owned(), USER_AGENT.to_owned()),
        (CLIENT_HEADER.to_owned(), CLIENT.to_owned()),
        (SESSION_HEADER.to_owned(), session_id.to_owned()),
        (SESSION_ID_HEADER.to_owned(), session_id.to_owned()),
        (AFFINITY_HEADER.to_owned(), session_id.to_owned()),
        ("X-Session-Id".to_owned(), session_id.to_owned()),
        (PROJECT_HEADER.to_owned(), PROJECT.to_owned()),
    ];
    if let Some(org) = org_id.filter(|value| !value.is_empty()) {
        out.push((ORG_HEADER.to_owned(), org.to_owned()));
    }
    out
}

fn first_text(request: &ChatRequest, role: MessageRole) -> String {
    request
        .messages
        .iter()
        .find(|message| message.role == role)
        .map(|message| content_to_text(&message.content))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::{Message, MessageContent};

    fn request(turns: &[(MessageRole, &str)]) -> ChatRequest {
        ChatRequest {
            model: "m".into(),
            messages: turns
                .iter()
                .map(|(role, text)| Message {
                    role: *role,
                    content: MessageContent::Text((*text).to_owned()),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                })
                .collect(),
            ..ChatRequest::default()
        }
    }

    /// The whole point: appending turns must not change the id, or every turn is a
    /// new session and the cache never hits.
    #[test]
    fn the_id_is_stable_across_turns_and_distinct_per_conversation_and_scope() {
        let opening = request(&[
            (MessageRole::System, "be terse"),
            (MessageRole::User, "hello"),
        ]);
        let later = request(&[
            (MessageRole::System, "be terse"),
            (MessageRole::User, "hello"),
            (MessageRole::Assistant, "hi"),
            (MessageRole::User, "and again"),
        ]);
        assert_eq!(session_id(&opening, "u1"), session_id(&later, "u1"));
        assert_ne!(session_id(&opening, "u1"), session_id(&opening, "u2"));
        let other = request(&[(MessageRole::User, "different")]);
        assert_ne!(session_id(&opening, "u1"), session_id(&other, "u1"));
        assert!(session_id(&opening, "u1").starts_with("ses_"));
        assert_eq!(session_id(&opening, "u1").len(), 30);
        assert_eq!(
            session_id(&request(&[(MessageRole::User, "hello")]), "u1"),
            "ses_4fc33037e467RcjEJ1hYLlXqKU",
            "must match the TypeScript adapter's session id byte-for-byte"
        );
    }

    #[test]
    fn the_headers_name_the_session_and_the_client() {
        let headers = headers("ses_abc", Some("wrk_123"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == SESSION_HEADER && value == "ses_abc"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == SESSION_ID_HEADER && value == "ses_abc"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == AFFINITY_HEADER && value == "ses_abc"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == "X-Session-Id" && value == "ses_abc"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == CLIENT_HEADER && value == CLIENT));
        assert!(headers
            .iter()
            .any(|(name, value)| name == "User-Agent" && value == USER_AGENT));
        assert!(headers
            .iter()
            .any(|(name, value)| name == PROJECT_HEADER && value == PROJECT));
        assert!(headers
            .iter()
            .any(|(name, value)| name == ORG_HEADER && value == "wrk_123"));
    }
}
