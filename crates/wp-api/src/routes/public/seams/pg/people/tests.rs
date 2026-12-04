//! What the person-shaped seam must get right.
//!
//! These are the mapper tests: the SQL is a string no compiler can see, so what is provable
//! offline is that a row reaches the assembler as plaintext, that an unopenable row never
//! reaches it at all, and that a missing key degrades to "nothing ciphertext-shaped" instead
//! of failing the request.

use chrono::NaiveDateTime;
use wp_core::PersonalCrypto;
use wp_db::models::knowledge::KnowledgeEntryRow;
use wp_db::models::memory::MemoryRow;
use wp_db::models::personalization::UserPersonalizationRow;
use wp_db::models::quick_answer::QuickAnswerRow;
use wp_db::models::skill::SkillRow;
use wp_features::person::PersonalizationState;

use super::{answers_from, block_of, knowledge_from, memories_from, skills_from};

/// A fixed instant, so nothing here depends on the clock.
fn at() -> NaiveDateTime {
    NaiveDateTime::parse_from_str("2026-01-02 03:04:05", "%Y-%m-%d %H:%M:%S").expect("a literal")
}

/// A working key.
fn crypto() -> PersonalCrypto {
    PersonalCrypto::from_secret("a passphrase long enough to be a secret").expect("a key")
}

fn sealed(crypto: &PersonalCrypto, plain: &str) -> String {
    crypto.seal(plain).expect("the key seals")
}

fn memory(content: &str, active: bool) -> MemoryRow {
    MemoryRow {
        id: "m1".into(),
        user_id: "u1".into(),
        content: content.into(),
        source: "manual".into(),
        conversation_id: None,
        active,
        created_at: at(),
        updated_at: at(),
    }
}

fn entry(body: &str, active: bool) -> KnowledgeEntryRow {
    KnowledgeEntryRow {
        id: "k1".into(),
        user_id: "u1".into(),
        title: "Refunds".into(),
        body: body.into(),
        keywords: "refund, money back".into(),
        scope: "private".into(),
        active,
        created_at: at(),
        updated_at: at(),
    }
}

fn skill(content: &str, active: bool) -> SkillRow {
    SkillRow {
        id: "s1".into(),
        user_id: "u1".into(),
        name: "Deploy".into(),
        description: "When a release is asked for".into(),
        content: content.into(),
        visibility: "private".into(),
        active,
        slug: "deploy".into(),
        used_count: 0,
        last_used: None,
        created_at: at(),
        updated_at: at(),
    }
}

fn answer(body: &str, direct: bool, active: bool) -> QuickAnswerRow {
    QuickAnswerRow {
        id: "q1".into(),
        user_id: "u1".into(),
        title: "Where is it".into(),
        triggers: "where, location\n".into(),
        body: body.into(),
        direct,
        command: Some("where".into()),
        uses: 0,
        last_used: None,
        active,
        created_at: at(),
        updated_at: at(),
    }
}

/// The whole point: ciphertext arrives as text, and the assembler can match on it.
#[test]
fn a_stored_fact_reaches_the_assembler_as_plaintext() {
    let crypto = crypto();
    let rows = vec![memory(&sealed(&crypto, "prefers rust"), true)];
    assert_eq!(memories_from(&rows, Some(&crypto)), vec!["prefers rust".to_owned()]);
}

/// `personalize: false` parks a fact; the row must not travel.
#[test]
fn an_inactive_row_is_not_sent() {
    let crypto = crypto();
    let rows = vec![memory(&sealed(&crypto, "parked"), false)];
    assert!(memories_from(&rows, Some(&crypto)).is_empty());
    assert!(knowledge_from(&[entry(&sealed(&crypto, "body"), false)], Some(&crypto)).is_empty());
    assert!(skills_from(&[skill(&sealed(&crypto, "doc"), false)], Some(&crypto)).is_empty());
    assert!(answers_from(&[answer(&sealed(&crypto, "an"), true, false)], Some(&crypto)).is_empty());
}

/// A body that will not authenticate must not become an empty string in a prompt: a heading
/// with nothing under it reads as though the knowledge were blank.
#[test]
fn a_row_that_will_not_open_is_dropped_rather_than_emptied() {
    let crypto = crypto();
    let damaged = "v1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAA";
    assert!(knowledge_from(&[entry(damaged, true)], Some(&crypto)).is_empty());
    assert!(skills_from(&[skill(damaged, true)], Some(&crypto)).is_empty());
    // A `direct` answer with no body would end the turn with an empty reply, which is the
    // worst outcome of the three, so it goes too.
    assert!(answers_from(&[answer(damaged, true, true)], Some(&crypto)).is_empty());
    assert!(memories_from(&[memory(damaged, true)], Some(&crypto)).is_empty());
}

/// No key is a state: the plaintext columns still travel, the ciphertext ones contribute
/// nothing, and nothing panics.
#[test]
fn without_a_key_the_plaintext_columns_still_count() {
    let row = UserPersonalizationRow {
        id: "p1".into(),
        user_id: "u1".into(),
        custom_instructions: Some("v1:stored-but-unopenable".into()),
        nickname: Some("YG".into()),
        occupation: None,
        more_info: None,
        tone: Some("terse".into()),
        enabled: true,
        created_at: at(),
        updated_at: at(),
    };
    let block = block_of(&row, None);
    assert_eq!(block.nickname.as_deref(), Some("YG"));
    assert_eq!(block.tone.as_deref(), Some("terse"));
    assert_eq!(block.custom_instructions, None);
    assert!(block.has_content());
    assert!(block.enabled);
}

/// The profile opens field by field, so one bad column does not cost the rest.
#[test]
fn a_profile_field_that_will_not_open_does_not_cost_the_others() {
    let crypto = crypto();
    let row = UserPersonalizationRow {
        id: "p1".into(),
        user_id: "u1".into(),
        custom_instructions: Some(sealed(&crypto, "be brief")),
        nickname: Some("  ".into()),
        occupation: Some("v1:broken".into()),
        more_info: Some(sealed(&crypto, "ships on Fridays")),
        tone: None,
        enabled: true,
        created_at: at(),
        updated_at: at(),
    };
    let block = block_of(&row, Some(&crypto));
    assert_eq!(block.custom_instructions.as_deref(), Some("be brief"));
    assert_eq!(block.more_info.as_deref(), Some("ships on Fridays"));
    assert_eq!(block.occupation, None);
    // A blank nickname is absent, not a name made of spaces.
    assert_eq!(block.nickname, None);
}

/// Triggers are parsed from the stored line, and an empty entry never survives to match
/// every question.
#[test]
fn triggers_are_split_and_blanks_dropped() {
    let crypto = crypto();
    let rows = answers_from(&[answer(&sealed(&crypto, "on the shelf"), true, true)], Some(&crypto));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].triggers, vec!["where".to_owned(), "location".to_owned()]);
    assert!(rows[0].direct);
    assert_eq!(rows[0].command.as_deref(), Some("where"));
}

/// The three states must stay distinguishable: absent is on, a failed read is off, and a
/// present row answers its own flag.
#[test]
fn the_three_personalization_states_mean_three_things() {
    assert!(PersonalizationState::Absent.enabled());
    assert!(!PersonalizationState::Unreadable.enabled());
    let crypto = crypto();
    let row = UserPersonalizationRow {
        id: "p1".into(),
        user_id: "u1".into(),
        custom_instructions: None,
        nickname: None,
        occupation: None,
        more_info: None,
        tone: None,
        enabled: false,
        created_at: at(),
        updated_at: at(),
    };
    assert!(!PersonalizationState::Present(block_of(&row, Some(&crypto))).enabled());
}
