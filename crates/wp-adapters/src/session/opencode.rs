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

/// The header OpenCode reads the id from.
pub const SESSION_HEADER: &str = "x-opencode-session";

/// The user agent OpenCode expects instead of the generic SDK one.
pub const USER_AGENT: &str = "waypoint/1.0";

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
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("wp-{}", &hex[..32])
}

/// The headers every OpenCode chat request carries.
pub fn headers(session_id: &str) -> Vec<(String, String)> {
    vec![
        (SESSION_HEADER.to_owned(), session_id.to_owned()),
        ("User-Agent".to_owned(), USER_AGENT.to_owned()),
    ]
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
        assert!(session_id(&opening, "u1").starts_with("wp-"));
        assert_eq!(session_id(&opening, "u1").len(), 35);
    }

    #[test]
    fn the_headers_name_the_session_and_the_client() {
        let headers = headers("wp-abc");
        assert!(headers
            .iter()
            .any(|(name, value)| name == SESSION_HEADER && value == "wp-abc"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == "User-Agent" && value == USER_AGENT));
    }
}
