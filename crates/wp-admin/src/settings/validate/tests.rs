//! Tests for bounds validation and the all-or-nothing write.

use super::*;
use crate::settings::{definition, definitions, StaticEnv, SystemEnv};
use serde_json::json;
use std::collections::BTreeMap;

#[derive(Default)]
struct MemStore {
    rows: BTreeMap<String, SettingValue>,
}

impl SettingStore for MemStore {
    fn upsert(&mut self, key: &str, value: SettingValue) {
        self.rows.insert(key.to_owned(), value);
    }
}

fn patch(entries: &[(&str, Value)]) -> Map<String, Value> {
    entries
        .iter()
        .map(|(key, value)| ((*key).to_owned(), value.clone()))
        .collect()
}

/// **The invariant.** Every declared default must pass its own validation,
/// because that is the state every fresh install is in. The first registry
/// declared the session lifetimes in hours and days while validation compared
/// milliseconds: `24h` (86,400,000) exceeded a maximum of `720`, so both keys
/// were unsettable and nothing else in the system noticed.
#[test]
fn every_declared_default_passes_its_own_validation() {
    for entry in definitions() {
        let default = entry.default_value(&SystemEnv);
        let raw = default.to_json();
        validate(entry, &raw).unwrap_or_else(|err| {
            panic!("default for {} does not validate: {err}", entry.key)
        });
    }
    // The specific pair that broke it, spelled out so a future bound edit that
    // reintroduces a display-unit maximum fails here with the reason attached.
    let access = definition("auth.accessTokenTtl").expect("declared");
    assert_eq!(access.default_value(&StaticEnv::empty()), SettingValue::Number(86_400_000.0));
    assert!(validate(access, &json!("24h")).is_ok(), "24h must be settable");
    assert_eq!(access.max, Some(2_592_000_000.0), "the bound is ms, not hours");
}

/// **The invariant.** An out-of-range write errors and stores nothing. A clamp
/// would leave the operator believing the value they typed is in force.
#[test]
fn bounds_reject_they_do_not_clamp() {
    let mut store = MemStore::default();
    let err = update(&patch(&[("gateway.maxBodyMb", json!(9_999))]), &mut store)
        .expect_err("9999 MB is above the 512 bound");
    assert_eq!(err.code(), "INVALID_SETTING");
    assert_eq!(err.status(), 400);
    match &err {
        Error::SettingsRejected(faults) => {
            assert_eq!(faults[0].key, "gateway.maxBodyMb");
            assert!(faults[0].message.contains("512"), "the bound is named: {}", faults[0].message);
            assert!(
                !faults[0].message.contains("9999"),
                "the message names the rule, never the value"
            );
        }
        other => panic!("expected SettingsRejected, got {other:?}"),
    }
    assert!(store.rows.is_empty(), "nothing may be stored, and nothing may be clamped");

    // A duration above its ceiling is rejected in the unit it is written in.
    let too_long = update(&patch(&[("auth.accessTokenTtl", json!("400d"))]), &mut store)
        .expect_err("400d is above the 30d bound");
    let rendered = format!("{too_long:?}");
    assert!(rendered.contains("30d"), "the bound must read as 30d: {rendered}");
    assert!(store.rows.is_empty());

    // And the value just inside the bound is accepted unchanged.
    update(&patch(&[("gateway.maxBodyMb", json!(512))]), &mut store).expect("512 is the bound");
    assert_eq!(store.rows["gateway.maxBodyMb"], SettingValue::Number(512.0));
}

/// A duration is validated in **milliseconds**, so a bare number is milliseconds
/// and `24h` is 86,400,000 — not 24. Reading them differently is the unit bug.
#[test]
fn a_written_duration_is_validated_in_milliseconds() {
    let access = definition("auth.accessTokenTtl").expect("declared");
    assert_eq!(validate(access, &json!("24h")), Ok(SettingValue::Number(86_400_000.0)));
    assert_eq!(validate(access, &json!(86_400_000)), Ok(SettingValue::Number(86_400_000.0)));
    // 720 is a legal number of *milliseconds* only if it clears the 1h floor,
    // which it does not: a display-unit maximum would have accepted it.
    assert!(validate(access, &json!(720)).is_err());
    assert!(validate(access, &json!("soon")).is_err());
    assert_eq!(
        validate(access, &json!("1h")),
        Ok(SettingValue::Number(3_600_000.0)),
        "the floor is inclusive"
    );
    // A duration is read back in the unit a person writes, whatever the display
    // unit on the declaration says (this one displays in hours).
    assert_eq!(format_duration(86_400_000.0), "1d");
    assert_eq!(format_duration(90_000.0), "90s");
    assert_eq!(format_duration(500.0), "500ms");
    for bad in ["", "h", "24 h", "-1h", "1e3", "1..5h", "24hh"] {
        assert_eq!(duration_to_ms(&json!(bad)), None, "{bad:?} must not parse");
    }
}

/// All-or-nothing: one unknown key or one bad value rejects the patch and the
/// good half is not applied either.
#[test]
fn one_bad_entry_rejects_the_whole_patch() {
    let mut store = MemStore::default();
    let err = update(
        &patch(&[
            ("gateway.maxBodyMb", json!(50)),
            ("gateway.notASetting", json!(1)),
        ]),
        &mut store,
    )
    .expect_err("an unknown key rejects the patch");
    match &err {
        Error::SettingsRejected(faults) => {
            assert_eq!(faults.len(), 1);
            assert_eq!(faults[0].key, "gateway.notASetting");
            assert_eq!(faults[0].message, "Unknown setting.");
        }
        other => panic!("expected SettingsRejected, got {other:?}"),
    }
    assert!(store.rows.is_empty(), "the good half must not land on its own");

    update(&patch(&[("gateway.maxBodyMb", json!(50))]), &mut store).expect("a good patch");
    assert_eq!(store.rows.len(), 1);
}
