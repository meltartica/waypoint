//! How each person-shaped block is worded.
//!
//! The wording is the feature: a block that reads like a database dump gets summarised,
//! and a block that reads like an instruction gets followed. Each renderer therefore
//! states what the text **is** ("what you know about this person") before it states the
//! facts, and returns `None` rather than an empty string when it has nothing to say —
//! an empty block still changes the request prefix and still costs a cached read.
//!
//! ## Why the tone is an id and not a sentence
//!
//! `tone` is stored as a preset id (`friendly`, `concise`, …) so the copy can be reworded
//! later without rewriting everybody's setting; [`tone_sentence`] is the one place the id
//! becomes words.

use crate::person::{KnowledgeEntry, PersonalizationBlock, QuickAnswer, SkillEntry};

/// The sentence a tone preset stands for, or `None` for the default.
pub fn tone_sentence(tone: &str) -> Option<&'static str> {
    match tone {
        "friendly" => Some("Write in a warm, conversational tone."),
        "concise" => Some("Be terse: short sentences, no preamble."),
        "formal" => Some("Write formally and impersonally."),
        "playful" => Some("Write with light humour where it fits."),
        _ => None,
    }
}

/// The profile block: who this person is and how they want to be answered.
pub fn profile_block(row: &PersonalizationBlock) -> Option<String> {
    if !row.enabled || !row.has_content() {
        return None;
    }
    let mut lines = vec!["What you know about the person you are talking to:".to_owned()];
    if let Some(nickname) = row.nickname.as_deref().filter(|v| !v.is_empty()) {
        lines.push(format!("- They go by {nickname}."));
    }
    if let Some(occupation) = row.occupation.as_deref().filter(|v| !v.is_empty()) {
        lines.push(format!("- Their occupation is {occupation}."));
    }
    if let Some(more) = row.more_info.as_deref().filter(|v| !v.is_empty()) {
        lines.push(format!("- {more}"));
    }
    if let Some(sentence) = row.tone.as_deref().and_then(tone_sentence) {
        lines.push(format!("- {sentence}"));
    }
    if let Some(instructions) = row.custom_instructions.as_deref().filter(|v| !v.is_empty()) {
        lines.push(String::new());
        lines.push("Their standing instructions, which take precedence over the above:".to_owned());
        lines.push(instructions.to_owned());
    }
    Some(lines.join("\n"))
}

/// The memory block: the facts someone chose to keep.
pub fn memory_block(memories: &[String]) -> Option<String> {
    let facts: Vec<&str> = memories
        .iter()
        .map(String::as_str)
        .filter(|fact| !fact.trim().is_empty())
        .collect();
    if facts.is_empty() {
        return None;
    }
    let bullets: Vec<String> = facts.iter().map(|fact| format!("- {fact}")).collect();
    Some(format!(
        "Things you have learned about this person and should remember:\n{}",
        bullets.join("\n")
    ))
}

/// The knowledge block: entries the question's keywords selected.
pub fn knowledge_block(matched: &[&KnowledgeEntry]) -> Option<String> {
    if matched.is_empty() {
        return None;
    }
    let entries: Vec<String> = matched
        .iter()
        .map(|entry| format!("### {}\n{}", entry.title, entry.body.trim()))
        .collect();
    Some(format!(
        "Reference material that may be relevant. Prefer it over your own assumptions:\n\n{}",
        entries.join("\n\n")
    ))
}

/// The skills index: what is available, and how to ask for it.
///
/// The index is short on purpose. The document itself is long, so paying for its tokens on
/// every unrelated request is exactly the cost the personalization features exist to
/// avoid.
pub fn skills_index_block(skills: &[SkillEntry]) -> Option<String> {
    let available: Vec<&SkillEntry> = skills
        .iter()
        .filter(|skill| skill.active && !skill.description.trim().is_empty())
        .collect();
    if available.is_empty() {
        return None;
    }
    let lines: Vec<String> = available
        .iter()
        .map(|skill| {
            format!(
                "- `{}` ({}) - {}",
                skill.slug, skill.name, skill.description
            )
        })
        .collect();
    Some(format!(
        "Skills you can use. When one applies, say so; the person can ask for it with \
         `/skill <slug>` and the whole document is then included:\n{}",
        lines.join("\n")
    ))
}

/// A saved answer, as context the model should phrase from.
pub fn quick_answer_block(answer: &QuickAnswer) -> Option<String> {
    if answer.body.trim().is_empty() {
        return None;
    }
    Some(format!(
        "This person has a saved answer for this request. Use it as the substance of your \
         reply:\n### {}\n{}",
        answer.title,
        answer.body.trim()
    ))
}

/// A skill document, included whole because the request named it.
pub fn skill_document_block(slug: &str, document: Option<&str>) -> String {
    match document {
        Some(content) => format!(
            "The request below asked for a skill, so the whole document is included.\n\n{content}"
        ),
        None => format!(
            "The request below asked for the skill \"{slug}\", which does not exist or is not \
             available to this account. Say so rather than inventing what it contained."
        ),
    }
}

/// Join the blocks into the one system message, or `None` when nothing was produced.
///
/// Two newlines rather than one: a block is a section, and a single newline between
/// sections is how two unrelated instructions end up reading as one paragraph.
pub fn join_blocks(blocks: &[String]) -> Option<String> {
    let present: Vec<&str> = blocks
        .iter()
        .map(String::as_str)
        .filter(|block| !block.trim().is_empty())
        .collect();
    (!present.is_empty()).then(|| present.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(nickname: Option<&str>, instructions: Option<&str>) -> PersonalizationBlock {
        PersonalizationBlock {
            custom_instructions: instructions.map(str::to_owned),
            nickname: nickname.map(str::to_owned),
            occupation: None,
            more_info: None,
            tone: None,
            enabled: true,
        }
    }

    /// An enabled-but-empty row renders nothing, because an empty block still changes the
    /// request prefix and still costs a cached read.
    #[test]
    fn an_empty_or_disabled_row_renders_nothing() {
        assert_eq!(profile_block(&row(None, None)), None);
        let mut disabled = row(Some("Ada"), None);
        disabled.enabled = false;
        assert_eq!(profile_block(&disabled), None);
        // And an empty list is not a block either.
        assert_eq!(memory_block(&[]), None);
        assert_eq!(memory_block(&["  ".into()]), None);
        assert_eq!(join_blocks(&[]), None);
        assert_eq!(join_blocks(&["  ".to_owned()]), None);
    }

    /// Standing instructions are separated from the facts, because they outrank them.
    #[test]
    fn standing_instructions_are_separated_from_the_facts() {
        let block = profile_block(&row(Some("Ada"), Some("never use bullet points"))).unwrap();
        assert!(block.starts_with("What you know about the person"));
        assert!(block.contains("- They go by Ada."));
        let instructions_at = block.find("standing instructions").expect("a labelled section");
        let name_at = block.find("They go by").expect("the name");
        assert!(instructions_at > name_at, "instructions come last, and outrank");
        assert!(block.ends_with("never use bullet points"));
    }

    /// A tone id becomes a sentence, and an unknown id adds nothing rather than echoing.
    #[test]
    fn a_tone_id_becomes_a_sentence_and_an_unknown_one_adds_nothing() {
        let mut with_tone = row(Some("Ada"), None);
        with_tone.tone = Some("concise".into());
        assert!(profile_block(&with_tone).unwrap().contains("Be terse"));
        with_tone.tone = Some("nonexistent".into());
        assert!(!profile_block(&with_tone).unwrap().contains("nonexistent"));
    }

    /// The skills index names the slug and the trigger, and a skill with no description is
    /// not offered (it would be a name and nothing to decide from).
    #[test]
    fn the_skills_index_names_the_slug_and_hides_descriptionless_skills() {
        let skills = vec![
            SkillEntry {
                slug: "commit-helper".into(),
                name: "Commit helper".into(),
                description: "Write commit messages".into(),
                content: "body".into(),
                active: true,
            },
            SkillEntry {
                slug: "silent".into(),
                name: "Silent".into(),
                description: String::new(),
                content: "body".into(),
                active: true,
            },
        ];
        let block = skills_index_block(&skills).unwrap();
        assert!(block.contains("`commit-helper` (Commit helper) - Write commit messages"));
        assert!(!block.contains("`silent`"));
        assert!(block.contains("/skill <slug>"));
    }

    /// A skill the account does not have is reported, not invented.
    #[test]
    fn a_missing_skill_document_is_reported() {
        let block = skill_document_block("ghost", None);
        assert!(block.contains("\"ghost\"") && block.contains("does not exist"));
    }
}
