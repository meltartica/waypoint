//! The inputs one turn's personalization is assembled from.
//!
//! Split from `person/mod.rs` at the 300-line budget: these are the **shapes** the caller
//! decrypts rows into, and `mod.rs` is the assembly that decides what is injected and in what
//! order. Every field here is plaintext: the rows in Postgres are AES-256-GCM ciphertext and
//! decryption is the caller's job, so nothing in this crate can accidentally match a keyword
//! against a `v1:` envelope.

/// The stored personalization row, decrypted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PersonalizationBlock {
    /// Instructions that precede everything else.
    pub custom_instructions: Option<String>,
    /// Preferred name.
    pub nickname: Option<String>,
    /// Occupation.
    pub occupation: Option<String>,
    /// Anything else.
    pub more_info: Option<String>,
    /// Preset id from the client's tone list.
    pub tone: Option<String>,
    /// Whether the stored row asks to be sent.
    pub enabled: bool,
}

impl PersonalizationBlock {
    /// True when the row would contribute anything.
    ///
    /// `enabled` alone is not enough: an enabled row with every field empty would add an
    /// empty system message, which changes the request prefix and defeats provider-side
    /// prompt caching for no content at all.
    pub fn has_content(&self) -> bool {
        [
            &self.custom_instructions,
            &self.nickname,
            &self.occupation,
            &self.more_info,
        ]
        .iter()
        .any(|field| field.as_deref().is_some_and(|value| !value.is_empty()))
    }
}

/// Whether personalization is on, and why.
///
/// Three states, because "no row yet" and "the read failed" must not answer the same:
/// an absent row means **on** (a fresh account has configured nothing, which is not a
/// refusal), while a failed read means **off**, because sending stale personal context to
/// a model is a worse failure than sending none.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum PersonalizationState {
    /// No row: never configured, so the feature is on.
    #[default]
    Absent,
    /// The stored row.
    Present(PersonalizationBlock),
    /// The row could not be read, so nothing person-shaped is sent.
    Unreadable,
}

impl PersonalizationState {
    /// Whether the person blocks may be injected.
    pub fn enabled(&self) -> bool {
        match self {
            Self::Absent => true,
            Self::Present(row) => row.enabled,
            Self::Unreadable => false,
        }
    }

    /// The row, when there is one to render.
    pub fn block(&self) -> Option<&PersonalizationBlock> {
        match self {
            Self::Present(row) => Some(row),
            Self::Absent | Self::Unreadable => None,
        }
    }
}

/// One knowledge entry, decrypted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeEntry {
    /// Display title.
    pub title: String,
    /// The knowledge itself.
    pub body: String,
    /// Space or comma separated terms that select this entry.
    pub keywords: String,
    /// Whether the entry may be matched at all.
    pub active: bool,
}

/// One skill, decrypted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillEntry {
    /// Owner-scoped slug; this is what `/skill <slug>` names.
    pub slug: String,
    /// From the front matter.
    pub name: String,
    /// From the front matter: when the skill should be used.
    pub description: String,
    /// The whole document, front matter included.
    pub content: String,
    /// Whether the skill is offered at all.
    pub active: bool,
}

/// One canned answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickAnswer {
    /// Row id, echoed to the caller so its use count can be recorded.
    pub id: String,
    /// What the user calls it.
    pub title: String,
    /// The answer itself.
    pub body: String,
    /// Phrases that select this answer.
    pub triggers: Vec<String>,
    /// Whether the reply skips the model entirely.
    pub direct: bool,
    /// Slash command without the slash, if it has one.
    pub command: Option<String>,
}

/// Everything one turn's personalization reads.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PersonContext {
    /// The stored personalization and whether it is on.
    pub personalization: PersonalizationState,
    /// Decrypted, active memories.
    pub memories: Vec<String>,
    /// Knowledge entries, active ones only.
    pub knowledge: Vec<KnowledgeEntry>,
    /// Skills the viewer may use.
    pub skills: Vec<SkillEntry>,
    /// The viewer's canned answers.
    pub quick_answers: Vec<QuickAnswer>,
}

use wp_types::{Message, MessageContent, MessageRole};

/// The question a request is asking: the last user turn's text.
///
/// Content parts contribute their text; images are handled by the message builder, and a
/// question made only of images matches no keyword — which is correct, because it has no
/// keywords.
pub fn last_user_text(messages: &[Message]) -> String {
    for message in messages.iter().rev() {
        if message.role != MessageRole::User {
            continue;
        }
        return match &message.content {
            MessageContent::Text(text) => text.clone(),
            MessageContent::Parts(parts) => parts
                .iter()
                .filter_map(|part| match part {
                    wp_types::ContentPart::Text { text } => Some(text.as_str()),
                    wp_types::ContentPart::Image { .. } => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
        };
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The last user turn is the question, and content parts contribute their text.
    #[test]
    fn the_question_is_the_last_user_turn() {
        let messages = vec![
            Message {
                role: MessageRole::User,
                content: MessageContent::Text("first".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            Message {
                role: MessageRole::Assistant,
                content: MessageContent::Text("ignored".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            Message {
                role: MessageRole::User,
                content: MessageContent::Parts(vec![
                    wp_types::ContentPart::Text { text: "second".into() },
                    wp_types::ContentPart::Image {
                        mime_type: "image/png".into(),
                        data: "AAA".into(),
                    },
                ]),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
        ];
        assert_eq!(last_user_text(&messages), "second");
        assert!(last_user_text(&[]).is_empty());
    }
}
