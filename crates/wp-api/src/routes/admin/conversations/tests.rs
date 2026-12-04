//! The one invariant this module owns, as a test: **metadata is not activity**.
//!
//! It lives in its own file because it is the property of the module tree rather than of one
//! handler: the rule is a value (`METADATA_TOUCH`), the SQL that implements it is beside it,
//! and the append path must be the only place that writes `now()`. A reader who moves a
//! handler between these files cannot move the rule without failing this.

use super::*;

/// **Invariant 4, first half.** Renaming, pinning and filing are metadata and must not move
/// `updated_at`; only appending a message is activity. The rule is a value per operation
/// and the SQL encodes it: a pinned parameter for metadata, `now()` for a turn.
#[test]
fn metadata_does_not_move_the_timestamp_and_a_turn_does() {
    assert_eq!(METADATA_TOUCH, Touched::ReadValue);
    assert_eq!(APPEND_TOUCH, Touched::Now);
    assert!(
        METADATA_SQL.contains("updated_at = $9"),
        "metadata pins the value it read: {METADATA_SQL}"
    );
    assert!(!METADATA_SQL.contains("now()"), "no clock in a metadata write");
    assert!(
        APPEND_TOUCH_SQL.contains("updated_at = now()"),
        "a turn is activity: {APPEND_TOUCH_SQL}"
    );
    assert!(!APPEND_TOUCH_SQL.contains("title"), "a turn does not rename by SQL");
}

/// **The ownership rule, as SQL.** Every statement that names a conversation row carries
/// `user_id = $` in its `WHERE`, so ownership is a property of the statement rather than of a
/// handler remembering to check first. `conversation_messages` is the one exception and is
/// deliberate: a child row is reached through its parent, after the parent's ownership read.
#[test]
fn every_conversation_statement_is_scoped_by_its_owner() {
    let source = [
        include_str!("crud.rs"),
        include_str!("folders.rs"),
        include_str!("messages.rs"),
        include_str!("search.rs"),
    ]
    .join("\n");
    let mut checked = 0;
    for chunk in source.split('"') {
        let statement = chunk.trim_start();
        let is_read_or_write = ["SELECT", "UPDATE", "DELETE"]
            .iter()
            .any(|verb| statement.starts_with(verb));
        let names_an_owned_table = ["conversations", "conversation_folders", "saved_prompts"]
            .iter()
            .any(|table| statement.contains(table));
        if !(is_read_or_write && names_an_owned_table) {
            continue;
        }
        assert!(
            statement.contains("user_id = $"),
            "an unscoped statement: {statement}"
        );
        checked += 1;
    }
    assert!(checked >= 8, "the scan found only {checked} statements");
}
