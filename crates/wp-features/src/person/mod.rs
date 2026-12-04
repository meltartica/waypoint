//! Person-shaped context: what the gateway knows about the caller, as prompt text.
//!
//! Ported from `services/prompt-personalization.ts` plus the block loaders it imported
//! from four routes. It lives outside the routes because the gateway speaks four chat
//! protocols and the person behind the request is the same person whichever one their
//! tool chose: injection used to exist only in `/v1/chat/completions`, so a Claude Code
//! or Codex session silently ignored instructions the dashboard had accepted — which
//! reads as the setting being broken, not as the protocol being different.
//!
//! ## One message, one fixed order
//!
//! [`personal_prompt`] returns **one joined system message**, prepended in the order
//! profile → memory → knowledge → skills index → quick answer → skills. One message
//! rather than four, and a fixed order, because **providers cache on the request prefix**:
//! the same account asking two different questions should present the same bytes up to the
//! question, which is what makes the injected context cost a cached read rather than fresh
//! input tokens. Four separate system messages would also let a provider reorder or merge
//! them, and the order is a decision.
//!
//! ## Two switches that are not the same switch
//!
//! - **`personalize: false`** is a per-request gateway extension. It suppresses the
//!   person-shaped blocks — profile, memory, knowledge, quick answers — and **not**
//!   skills: naming a skill is a request made in this message, and hiding the user's own
//!   tooling because they asked for one stateless turn removes capability, not context.
//! - **`personalizationEnabled`** is the stored setting, and its three states are not two:
//!   an **absent row means ON** (nobody has configured anything, which is not a refusal),
//!   and a **failed read means OFF** (sending stale personal context because a query
//!   errored is the wrong guess). See [`PersonalizationState`].
//!
//! ## Retrieval is keyword, never vector
//!
//! Knowledge entries and quick answers are selected by literal keyword matching — the
//! 4-character prefix allowance in `wp_core::keyword`, used rather than reimplemented. No
//! scoring, no fuzzy, no embeddings: a wrong canned answer is worse than a model call,
//! because it is confidently wrong in the user's own words.
//!
//! ## Everything here takes plaintext
//!
//! The rows in Postgres hold AES-256-GCM ciphertext. Decryption is the caller's job, and a
//! row that fails to decrypt must be skipped rather than passed on — so this module's
//! inputs are already-decrypted strings, and it cannot accidentally operate on ciphertext.

pub mod context;
pub mod r#match;
pub mod prompt;

pub use context::{last_user_text, 
    KnowledgeEntry, PersonalizationBlock, PersonalizationState, PersonContext, QuickAnswer,
    SkillEntry,
};

pub use prompt::{
    join_blocks, knowledge_block, memory_block, profile_block, quick_answer_block,
    skill_document_block, skills_index_block,
};
pub use r#match::{
    builtin_skill, match_quick_answer, requested_skill, retained_knowledge, BUILTIN_SKILLS,
};


/// A stored answer that replaces the model entirely.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectAnswer {
    /// Row id.
    pub id: String,
    /// Title.
    pub title: String,
    /// The answer text.
    pub body: String,
}

/// The resolved personalization for one turn.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PersonalPrompt {
    /// ONE joined system message, or `None` when there is nothing to say.
    pub system: Option<String>,
    /// A stored answer that ends the turn in the route's own envelope, with zero usage.
    pub direct: Option<DirectAnswer>,
}

/// Assemble the caller's personalization for one turn.
///
/// `personalize` is `false` only when the request said so; `None` means the default
/// (on). Skills are gathered in both cases — see the module docs.
pub fn personal_prompt(
    context: &PersonContext,
    question: &str,
    personalize: Option<bool>,
) -> PersonalPrompt {
    let person_blocks = if personalize == Some(false) || !context.personalization.enabled() {
        Vec::new()
    } else {
        person_shaped_blocks(context, question)
    };
    let direct = if personalize == Some(false) || !context.personalization.enabled() {
        None
    } else {
        match_quick_answer(&context.quick_answers, question)
            .filter(|answer| answer.direct)
            .map(|answer| DirectAnswer {
                id: answer.id.clone(),
                title: answer.title.clone(),
                body: answer.body.clone(),
            })
    };

    let mut blocks = person_blocks;
    // Skills go last: they are instructions for a task, while the blocks above are
    // context about a person, and the task-facing text belongs nearest the task.
    blocks.extend(skill_blocks(context, question));
    PersonalPrompt {
        system: join_blocks(&blocks),
        direct,
    }
}

/// profile → memory → knowledge → skills index → quick answer. The fixed order.
fn person_shaped_blocks(context: &PersonContext, question: &str) -> Vec<String> {
    let matched = retained_knowledge(&context.knowledge, question);
    let mut blocks = Vec::new();
    if let Some(block) = context.personalization.block().and_then(profile_block) {
        blocks.push(block);
    }
    if let Some(block) = memory_block(&context.memories) {
        blocks.push(block);
    }
    if let Some(block) = knowledge_block(&matched) {
        blocks.push(block);
    }
    if let Some(block) = skills_index_block(&context.skills) {
        blocks.push(block);
    }
    // A stored answer with `direct` off is context, not a reply: the person wrote what
    // they want said but still wants the model to phrase it against the question asked.
    if let Some(answer) = match_quick_answer(&context.quick_answers, question) {
        if !answer.direct {
            if let Some(block) = quick_answer_block(answer) {
                blocks.push(block);
            }
        }
    }
    blocks
}

/// The skill documents this request asked for: an explicit `/skill <slug>`, a shipped
/// built-in whose trigger the question matches, or nothing.
fn skill_blocks(context: &PersonContext, question: &str) -> Vec<String> {
    if let Some(slug) = requested_skill(question) {
        let document = context
            .skills
            .iter()
            .find(|skill| skill.active && skill.slug == slug)
            .map(|skill| skill.content.clone())
            .or_else(|| builtin_skill(&slug).map(|skill| skill.content.to_owned()));
        return vec![skill_document_block(&slug, document.as_deref())];
    }
    let Some(builtin) = BUILTIN_SKILLS
        .iter()
        .find(|skill| applies(skill.id, question))
    else {
        return Vec::new();
    };
    vec![builtin.content.to_owned()]
}

/// Whether a built-in skill's trigger matches. Kept as a keyword test, like every other
/// selector in this module, rather than a regex.
fn applies(id: &str, question: &str) -> bool {
    id == "scheduled-tasks" && crate::person::r#match::matches_schedule_words(question)
}


#[cfg(test)]
mod tests {
    use super::*;

    fn context() -> PersonContext {
        PersonContext {
            personalization: PersonalizationState::Present(PersonalizationBlock {
                custom_instructions: Some("answer in British English".into()),
                nickname: Some("Ada".into()),
                occupation: None,
                more_info: None,
                tone: None,
                enabled: true,
            }),
            memories: vec!["prefers tabs".into()],
            knowledge: vec![KnowledgeEntry {
                title: "Deploys".into(),
                body: "deploys happen on Fridays".into(),
                keywords: "deploy".into(),
                active: true,
            }],
            skills: vec![SkillEntry {
                slug: "commit-helper".into(),
                name: "Commit helper".into(),
                description: "Write commit messages".into(),
                content: "---\nname: Commit helper\n---\nbody".into(),
                active: true,
            }],
            quick_answers: vec![QuickAnswer {
                id: "q1".into(),
                title: "Refunds".into(),
                body: "Refunds take five days.".into(),
                triggers: vec!["refund".into()],
                direct: false,
                command: None,
            }],
        }
    }

    /// **The invariant, part one.** One joined system message, in the fixed order:
    /// profile → memory → knowledge → skills index → quick answer → skills.
    #[test]
    fn the_blocks_are_one_message_in_a_fixed_order() {
        // The question has to select each block, or the order under test is not produced.
        let prompt = personal_prompt(&context(), "when do deploys happen, and refunds?", None);
        let system = prompt.system.expect("one system message");
        let order = [
            "Ada",
            "prefers tabs",
            "deploys happen on Fridays",
            "Commit helper",
            "Refunds take five days.",
        ];
        let mut cursor = 0;
        for needle in order {
            let found = system[cursor..]
                .find(needle)
                .unwrap_or_else(|| panic!("{needle} out of order in {system}"));
            cursor += found;
        }
        // The quick answer is context here, not a reply, because `direct` is false.
        assert!(prompt.direct.is_none());
        assert!(system.contains("Use it as the substance of your reply"));
    }

    /// **The invariant, part two.** `personalize: false` suppresses the person blocks and
    /// **not** skills: the user asked for one stateless turn, not to lose their tooling.
    #[test]
    fn personalize_false_keeps_skills_and_drops_the_person_blocks() {
        let prompt = personal_prompt(&context(), "/skill commit-helper", Some(false));
        let system = prompt.system.expect("the skill document");
        assert!(system.contains("name: Commit helper"));
        assert!(!system.contains("prefers tabs"), "{system}");
        assert!(!system.contains("British English"), "{system}");
    }

    /// **The invariant, part three.** `personalizationEnabled`: an absent row is ON, a
    /// failed read is OFF, and a stored row is whatever it says.
    #[test]
    fn an_absent_row_is_on_and_a_failed_read_is_off() {
        assert!(PersonalizationState::Absent.enabled());
        assert!(!PersonalizationState::Unreadable.enabled());
        let off = PersonalizationState::Present(PersonalizationBlock {
            enabled: false,
            ..PersonalizationBlock::default()
        });
        assert!(!off.enabled());

        let mut context = context();
        context.personalization = PersonalizationState::Unreadable;
        let prompt = personal_prompt(&context, "when do deploys happen?", None);
        assert!(prompt.system.is_none(), "a failed read sends nothing at all");

        context.personalization = PersonalizationState::Absent;
        let prompt = personal_prompt(&context, "when do deploys happen?", None);
        assert!(prompt.system.is_some(), "a fresh account still gets its knowledge");
    }

    /// **The invariant, part four.** Retention is the `wp-core` keyword rule, so `deploy`
    /// matches "deploys" and a short term does not over-reach.
    #[test]
    fn retention_is_keyword_matching_through_wp_core() {
        let entries = vec![
            KnowledgeEntry {
                title: "Deploys".into(),
                body: "on Fridays".into(),
                keywords: "deploy".into(),
                active: true,
            },
            KnowledgeEntry {
                title: "Art".into(),
                body: "is long".into(),
                keywords: "art".into(),
                active: true,
            },
            KnowledgeEntry {
                title: "Inactive".into(),
                body: "never shown".into(),
                keywords: "deploy".into(),
                active: false,
            },
        ];
        let matched = retained_knowledge(&entries, "how do deploys work?");
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].title, "Deploys");
        // `art` must not match "article", and an inactive row never matches.
        assert!(retained_knowledge(&entries, "read the article").is_empty());
    }


    /// A direct quick answer ends the turn, and it resolves before any attachment work.
    #[test]
    fn a_direct_quick_answer_replaces_the_model() {
        let mut context = context();
        context.quick_answers[0].direct = true;
        let prompt = personal_prompt(&context, "refund please", None);
        assert_eq!(prompt.direct.expect("a direct answer").title, "Refunds");
        // And it is not also injected as context.
        assert!(!prompt.system.unwrap_or_default().contains("substance of your reply"));
    }
}
