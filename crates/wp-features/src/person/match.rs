//! Selecting what to inject: keyword retention, quick-answer triggers, `/skill`.
//!
//! Ported from the matching half of `routes/{knowledge,quick-answers,skills}.ts` and
//! `services/keyword-match.ts`. **Matching is case-insensitive, literal and unweighted**,
//! and the 4-character prefix allowance is `wp_core::keyword`'s — used, not
//! reimplemented, so `deploy` matches "deploys" and `art` does not match "article"
//! everywhere in the system at once.
//!
//! A wrong canned answer is worse than a model call: it is confidently wrong in the user's
//! own words. Hence no scoring, no fuzzy distance, no embeddings — the first entry whose
//! keyword matches wins, and if none matches nothing is injected.
//!
//! ## The built-in skill and its trigger
//!
//! The gateway ships one skill document (how to create and edit scheduled tasks) and
//! matches it on the **question**, not in every prompt: a skill document is long, and
//! paying for its tokens on every unrelated request is exactly the cost these features
//! exist to avoid. The trigger is a keyword list rather than a `RegExp` because the rest
//! of this module already has a keyword matcher, and two selectors that disagree about
//! what "daily" means is a bug waiting for a support ticket.

use crate::person::{KnowledgeEntry, QuickAnswer};

/// The command prefix that names a skill explicitly.
pub const SKILL_COMMAND: &str = "/skill";

/// A skill document the gateway ships with, and the words that select it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuiltinSkill {
    /// Stable id: what `/skill <id>` names.
    pub id: &'static str,
    /// The sentence the index shows.
    pub label: &'static str,
    /// The document itself.
    pub content: &'static str,
}

/// The built-ins this build ships.
///
/// `content` is the shipped document, which is prompt text rather than logic — it is
/// ported as data because that is what it is.
pub const BUILTIN_SKILLS: [BuiltinSkill; 1] = [BuiltinSkill {
    id: "scheduled-tasks",
    label: "creating and editing scheduled tasks",
    content: "Scheduled tasks (recurring prompts)\n\n\
              A scheduled task is a saved prompt plus a five-field cron expression, in this \
              instance's local time. Create one with `POST /scheduled-tasks` and a body of \
              `{name, prompt, schedule, provider?, model?}`.\n\n\
              - `schedule` is `minute hour day-of-month month day-of-week`. `*`, `a-b`, \
              `a-b/n`, `*/n` and `a,b,c` are supported; day-of-week accepts 0 or 7 for \
              Sunday; month and day **names** are rejected.\n\
              - Day-of-month and day-of-week are an OR when both are restricted, so \
              `0 9 1 * 1` means the 1st **or** any Monday.\n\
              - Leave `model` unset to let routing choose. A task with no model records a \
              failure rather than running.\n\
              - The next occurrence is computed from the next whole minute, so a task for \
              09:00 created at 09:00:30 first runs tomorrow.\n\n\
              Before creating one, confirm the time and the timezone with the person, and \
              show them the resulting expression in plain words.",
}];

/// The words that select the scheduled-tasks skill.
pub const SCHEDULE_TRIGGERS: [&str; 10] = [
    "schedule",
    "cron",
    "recurring",
    "daily",
    "weekly",
    "monthly",
    "hourly",
    "remind",
    "every",
    "task",
];

/// The built-in with this id, when there is one.
pub fn builtin_skill(id: &str) -> Option<&'static BuiltinSkill> {
    BUILTIN_SKILLS.iter().find(|skill| skill.id == id)
}

/// Knowledge entries whose keywords appear in the question.
///
/// Order is the stored order, and an inactive entry never matches: park-and-keep is what
/// `active` is for, and a disabled entry that still injected would make the switch
/// decorative.
pub fn retained_knowledge<'a>(
    entries: &'a [KnowledgeEntry],
    question: &str,
) -> Vec<&'a KnowledgeEntry> {
    entries
        .iter()
        .filter(|entry| entry.active && any_keyword_matches(&entry.keywords, question))
        .collect()
}

/// True when any of the entry's keywords matches the question.
fn any_keyword_matches(keywords: &str, question: &str) -> bool {
    keywords
        .split([',', '\n', ' ', '\t'])
        .map(str::trim)
        .filter(|keyword| !keyword.is_empty())
        .any(|keyword| wp_core::keyword::matches(question, keyword))
}

/// The canned answer this question asks for, if any.
///
/// An explicit command (`/refund`) wins over a trigger phrase: the person typed the command
/// to be unambiguous, and a trigger that happens to match first must not answer a different
/// question.
pub fn match_quick_answer<'a>(
    answers: &'a [QuickAnswer],
    question: &str,
) -> Option<&'a QuickAnswer> {
    if let Some(command) = command_of(question) {
        let by_command = answers
            .iter()
            .find(|answer| answer.command.as_deref() == Some(command.as_str()));
        if by_command.is_some() {
            return by_command;
        }
    }
    answers.iter().find(|answer| {
        answer
            .triggers
            .iter()
            .any(|trigger| wp_core::keyword::matches(question, trigger))
    })
}

/// The slash command a question starts with, without the slash.
fn command_of(question: &str) -> Option<String> {
    let trimmed = question.trim_start();
    let rest = trimmed.strip_prefix('/')?;
    let name: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    (!name.is_empty()).then(|| name.to_ascii_lowercase())
}

/// The skill an explicit `/skill <slug>` names, lowercased.
///
/// `/skill` is the mechanism the skills index tells the model to use, so it has to be
/// honoured here or the index is a promise nothing keeps.
pub fn requested_skill(question: &str) -> Option<String> {
    let lowered = question.to_ascii_lowercase();
    let at = lowered.find(SKILL_COMMAND)?;
    // `myskill` must not be read as a `/skill` mention.
    let before_ok = lowered[..at]
        .chars()
        .next_back()
        .is_none_or(|c| c.is_whitespace());
    if !before_ok {
        return None;
    }
    let rest = &lowered[at + SKILL_COMMAND.len()..];
    let slug: String = rest
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    (!slug.is_empty()).then_some(slug)
}

/// Whether the question is about scheduling, i.e. should get the built-in skill.
pub fn matches_schedule_words(question: &str) -> bool {
    SCHEDULE_TRIGGERS
        .iter()
        .any(|trigger| wp_core::keyword::matches(question, trigger))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(keywords: &str, active: bool) -> KnowledgeEntry {
        KnowledgeEntry {
            title: "T".into(),
            body: "B".into(),
            keywords: keywords.into(),
            active,
        }
    }

    fn answer(command: Option<&str>, triggers: &[&str], id: &str) -> QuickAnswer {
        QuickAnswer {
            id: id.into(),
            title: id.into(),
            body: "body".into(),
            triggers: triggers.iter().map(|t| (*t).to_owned()).collect(),
            direct: false,
            command: command.map(str::to_owned),
        }
    }

    /// Keywords are comma/space separated, inflect through `wp-core`, and an inactive
    /// entry never matches.
    #[test]
    fn knowledge_is_selected_by_keyword_and_an_inactive_entry_never_is() {
        let entries = vec![
            entry("deploy, release", true),
            entry("art", true),
            entry("deploy", false),
        ];
        let matched = retained_knowledge(&entries, "the deploys are late");
        assert_eq!(matched.len(), 1);
        assert!(retained_knowledge(&entries, "read the article").is_empty());
    }

    /// An explicit command beats a trigger, because the person typed it to be unambiguous.
    #[test]
    fn an_explicit_command_wins_over_a_trigger() {
        let answers = vec![
            answer(None, &["refund"], "triggered"),
            answer(Some("refund"), &[], "commanded"),
        ];
        assert_eq!(
            match_quick_answer(&answers, "/refund please").map(|a| a.id.as_str()),
            Some("commanded")
        );
        // Without the slash the trigger answers, and an unknown command falls through to
        // the triggers rather than matching nothing.
        assert_eq!(
            match_quick_answer(&answers, "how do refunds work").map(|a| a.id.as_str()),
            Some("triggered")
        );
        assert_eq!(
            match_quick_answer(&answers, "/unknown refund").map(|a| a.id.as_str()),
            Some("triggered")
        );
        assert_eq!(match_quick_answer(&answers, "hello"), None);
    }

    /// `/skill <slug>` is honoured, a word that merely contains it is not, and the slug is
    /// lowercased.
    #[test]
    fn an_explicit_skill_request_is_honoured() {
        assert_eq!(requested_skill("/skill commit-helper"), Some("commit-helper".into()));
        assert_eq!(
            requested_skill("please use /SKILL Commit-Helper now"),
            Some("commit-helper".into())
        );
        assert_eq!(requested_skill("myskill is not a request"), None);
        assert_eq!(requested_skill("/skill"), None);
        assert_eq!(requested_skill("nothing here"), None);
    }

    /// The built-in skill's trigger is a keyword test, so "daily" and "recurring" both fire
    /// and an unrelated question does not.
    #[test]
    fn the_schedule_trigger_is_a_keyword_match() {
        assert!(matches_schedule_words("set up a daily standup reminder"));
        assert!(matches_schedule_words("can you make this recurring?"));
        assert!(matches_schedule_words("what cron expression is that"));
        assert!(!matches_schedule_words("what is the weather"));
        assert!(builtin_skill("scheduled-tasks").is_some());
        assert!(builtin_skill("ghost").is_none());
    }
}
