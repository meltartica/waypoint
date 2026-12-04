//! Setup, enable and disable, over the rows they write.

use super::*;

const NOW_MS: i64 = 1_700_000_000_000;

fn empty_codes() -> JsonColumn<Vec<String>> {
    JsonColumn::absent()
}

/// The invariant, first half: setup stores the secret and does **not** enable,
/// and re-running it on an enabled account does not switch the requirement off.
#[test]
fn setup_stores_the_secret_without_enabling_the_requirement() {
    let secret = totp::generate_secret(totp::SECRET_BYTES);
    let fresh = begin_setup(false, secret.clone());
    assert_eq!(fresh.secret, secret);
    assert!(!fresh.enabled);
    let reopened = begin_setup(true, totp::generate_secret(totp::SECRET_BYTES));
    assert!(reopened.enabled, "re-running setup must not disable 2FA");
    assert_ne!(reopened.secret, fresh.secret, "a new setup overwrites the secret");
}

/// The invariant, second half: enabling needs a code that belongs to the stored
/// secret, and a success regenerates ten codes.
#[test]
fn enabling_requires_a_working_code_and_regenerates_ten_codes() {
    let secret = totp::generate_secret(totp::SECRET_BYTES);
    assert_eq!(enable(Some(&secret), "000000", NOW_MS), EnableOutcome::InvalidCode);
    assert_eq!(enable(None, "123456", NOW_MS), EnableOutcome::NoSecret);
    assert_eq!(enable(Some(""), "123456", NOW_MS), EnableOutcome::NoSecret);

    let code = totp::current_code(&secret, NOW_MS).expect("code");
    let EnableOutcome::Enabled { codes } = enable(Some(&secret), &code, NOW_MS) else {
        panic!("a valid code must enable");
    };
    assert_eq!(codes.len(), BACKUP_CODE_COUNT);
    let again = enable(Some(&secret), &code, NOW_MS);
    let EnableOutcome::Enabled { codes: second } = again else {
        panic!("re-enabling is allowed");
    };
    assert_ne!(codes, second, "codes are regenerated, never preserved");
}

/// Disabling accepts a TOTP code or a recovery code, and clears **both** columns:
/// a disabled account holding a usable secret is a factor anyone reading the
/// column could re-enable.
#[test]
fn disabling_accepts_either_code_kind_and_clears_the_secret_and_the_codes() {
    let secret = totp::generate_secret(totp::SECRET_BYTES);
    let codes = totp::generate_backup_codes(BACKUP_CODE_COUNT);
    let stored = JsonColumn::value_of(codes.clone());

    assert_eq!(disable(None, &stored, "123456", NOW_MS), DisableOutcome::NoSecret);
    assert_eq!(disable(Some(&secret), &stored, "000000", NOW_MS), DisableOutcome::InvalidCode);

    let code = totp::current_code(&secret, NOW_MS).expect("code");
    let by_totp = disable(Some(&secret), &stored, &code, NOW_MS);
    assert_eq!(
        by_totp,
        DisableOutcome::Disabled {
            clear_secret: true,
            clear_codes: true,
            backup_codes_left: BACKUP_CODE_COUNT
        }
    );
    // A recovery code is equally good proof, and one is spent doing it.
    let by_backup = disable(Some(&secret), &stored, &codes[0].to_lowercase(), NOW_MS);
    assert_eq!(
        by_backup,
        DisableOutcome::Disabled {
            clear_secret: true,
            clear_codes: true,
            backup_codes_left: BACKUP_CODE_COUNT - 1
        }
    );
}

/// A spent recovery code cannot be spent again, and an emptied list stays an
/// emptied list rather than becoming "never had any".
#[test]
fn a_recovery_code_is_single_use() {
    let codes = totp::generate_backup_codes(2);
    let after = consume_backup_code(&codes, &codes[0]).expect("first use spends it");
    assert_eq!(after.len(), 1);
    assert_eq!(after[0], codes[1]);
    assert_eq!(consume_backup_code(&after, &codes[0]), None, "no replay");
    let last = consume_backup_code(&after, &codes[1]).expect("last code spends");
    assert!(last.is_empty());
    assert_eq!(consume_backup_code(&[], "ABCDE-FGHJK"), None);
}

/// The state the page reads never includes the secret, and a JSON column that is
/// SQL `NULL` or the JSON literal `null` reads as "no codes" rather than panicking.
#[test]
fn the_described_state_never_carries_the_secret() {
    let secret = totp::generate_secret(totp::SECRET_BYTES);
    let with_codes = describe(true, Some(&secret), &JsonColumn::value_of(vec!["A-B".into()]));
    assert!(with_codes.enabled);
    assert!(with_codes.has_secret);
    assert_eq!(with_codes.backup_codes_left, 1);
    let blank = describe(false, None, &empty_codes());
    assert!(!blank.has_secret);
    assert_eq!(blank.backup_codes_left, 0);
    assert!(read_backup_codes(&JsonColumn::json_null()).is_empty());
}
