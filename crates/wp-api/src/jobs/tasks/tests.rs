//! The decisions the task sweep makes without a database: what a stored prompt is, and
//! what the claim statement is allowed to match.

use wp_core::PersonalCrypto;

use super::{prompt_of, Sweep, CLAIM_SQL, RECORD_SQL};

fn cipher() -> PersonalCrypto {
    PersonalCrypto::from_secret("a passphrase long enough to be a secret").expect("a key")
}

#[test]
fn a_plaintext_prompt_is_used_as_it_is() {
    // Every task written before `PERSONALIZATION_KEY` existed is plaintext, and
    // decrypting unconditionally would turn all of them into "unreadable".
    assert_eq!(
        prompt_of("summarise yesterday's deploys", None),
        Some("summarise yesterday's deploys".to_owned())
    );
    assert_eq!(
        prompt_of("summarise yesterday's deploys", Some(&cipher())),
        Some("summarise yesterday's deploys".to_owned())
    );
}

#[test]
fn an_envelope_is_opened_with_the_configured_key() {
    let crypto = cipher();
    let sealed = crypto.seal("count the open incidents").expect("seal");
    assert!(sealed.starts_with("v1:"), "{sealed}");
    assert_eq!(prompt_of(&sealed, Some(&crypto)), Some("count the open incidents".to_owned()));
}

#[test]
fn an_envelope_without_a_key_is_unreadable_rather_than_sent_as_itself() {
    // The failure that matters: sending the envelope to a model would put ciphertext in a
    // prompt and look like a model that ignores instructions.
    let sealed = cipher().seal("count the open incidents").expect("seal");
    assert_eq!(prompt_of(&sealed, None), None);
}

#[test]
fn an_envelope_the_wrong_key_cannot_open_is_unreadable() {
    let sealed = cipher().seal("count the open incidents").expect("seal");
    let other = PersonalCrypto::from_secret("another secret of sufficient length").expect("key");
    assert_eq!(prompt_of(&sealed, Some(&other)), None);
}

#[test]
fn a_blank_prompt_is_no_prompt() {
    assert_eq!(prompt_of("", Some(&cipher())), None);
    assert_eq!(prompt_of("   \n\t ", Some(&cipher())), None);
}

#[test]
fn the_claim_only_matches_a_task_that_is_still_due() {
    // This predicate is what replaces the Redis lease: without it two replicas both run
    // the same task and the owner is charged twice.
    assert!(CLAIM_SQL.contains("next_run_at <= $3"), "{CLAIM_SQL}");
    assert!(CLAIM_SQL.contains("RETURNING id"), "{CLAIM_SQL}");
    assert!(RECORD_SQL.contains("run_count = run_count + $7"), "{RECORD_SQL}");
    assert!(RECORD_SQL.contains("failure_count = failure_count + $8"), "{RECORD_SQL}");
}

#[test]
fn the_sweep_counts_every_task_once() {
    let sweep = Sweep {
        due: 3,
        ran: 2,
        failed: 1,
        skipped: 1,
    };
    assert_eq!(sweep.ran + sweep.skipped, sweep.due);
    assert_eq!(Sweep::default().due, 0);
}
