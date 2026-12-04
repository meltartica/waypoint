//! The interval, as a value.

use super::{interval_minutes, ENV_VAR, INTERVAL_MINUTES};

#[test]
fn an_absent_or_blank_variable_keeps_the_default() {
    assert_eq!(interval_minutes(None), INTERVAL_MINUTES);
    assert_eq!(interval_minutes(Some("   ")), INTERVAL_MINUTES);
}

#[test]
fn a_set_variable_is_trimmed_and_parsed() {
    assert_eq!(interval_minutes(Some(" 5 ")), 5);
    assert_eq!(interval_minutes(Some("0")), 0);
}

#[test]
fn something_that_is_not_a_number_keeps_the_default() {
    // A typo must not turn the sweep off: "disabled" is spelled `0`, and anything else
    // that does not parse is a mistake, not an instruction.
    assert_eq!(interval_minutes(Some("fifteen")), INTERVAL_MINUTES);
    assert_eq!(interval_minutes(Some("-5")), INTERVAL_MINUTES);
    assert_eq!(ENV_VAR, "OIDC_SWEEP_MINUTES");
}
