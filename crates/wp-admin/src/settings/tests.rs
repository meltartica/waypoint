//! Tests for the declaration machinery shared by the registry and the snapshot.

use super::*;
use serde_json::json;

/// The environment form of a default never reads the variable at import time,
/// and a malformed variable falls back instead of turning itself off.
#[test]
fn an_env_seeded_default_falls_back_when_the_variable_is_garbage() {
    let env = StaticEnv::empty()
        .with("ACCOUNT_QUARANTINE_MS", "45000")
        .with("PRICES_SYNC_INTERVAL_HOURS", "not-a-number");
    let quarantine = SettingDefault::EnvNumber {
        var: "ACCOUNT_QUARANTINE_MS",
        fallback: 120_000.0,
    };
    assert_eq!(quarantine.resolve(&env), SettingValue::Number(45_000.0));
    let prices = SettingDefault::EnvNumber {
        var: "PRICES_SYNC_INTERVAL_HOURS",
        fallback: 24.0,
    };
    assert_eq!(
        prices.resolve(&env),
        SettingValue::Number(24.0),
        "a typo must not disable the price refresh"
    );
}

/// A value round-trips through the JSON column unchanged, and a number that is
/// not representable as JSON is null rather than a silent zero.
#[test]
fn a_value_round_trips_through_json() {
    assert_eq!(SettingValue::Number(25.0).to_json(), json!(25.0));
    assert_eq!(SettingValue::Bool(true).to_json(), json!(true));
    assert_eq!(SettingValue::Text("x".into()).to_json(), json!("x"));
    assert_eq!(SettingValue::Number(f64::NAN).to_json(), Value::Null);
}
