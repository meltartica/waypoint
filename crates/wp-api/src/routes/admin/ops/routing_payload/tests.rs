//! The routing document: defaults, the option list, and what a stored row means.

use serde_json::json;

use super::{known, normalise, strategies, DEFAULT_MAX_RETRIES, DEFAULT_STRATEGY, MAX_RETRIES_LIMIT};

/// No row at all is the documented default, not an empty form.
#[test]
fn an_absent_row_reads_as_the_documented_default() {
    let value = normalise(None);
    assert_eq!(value["strategy"], DEFAULT_STRATEGY);
    assert_eq!(value["maxRetries"], DEFAULT_MAX_RETRIES);
}

/// A stored row wins, and both fields survive together.
#[test]
fn a_stored_row_is_honoured() {
    let value = normalise(Some(&json!({ "strategy": "cost_optimized", "maxRetries": 4 })));
    assert_eq!(value["strategy"], "cost_optimized");
    assert_eq!(value["maxRetries"], 4);
}

/// The malformed field is the one that falls back, and only that one.
///
/// This is the case that matters on a live deployment: a row written by an older build
/// can hold a good strategy beside a bad number, and resetting the strategy with it
/// would reorder traffic because a digit was wrong.
#[test]
fn a_malformed_field_falls_back_alone() {
    let value = normalise(Some(&json!({ "strategy": "priority", "maxRetries": 99 })));
    assert_eq!(value["strategy"], "priority");
    assert_eq!(value["maxRetries"], DEFAULT_MAX_RETRIES);

    let value = normalise(Some(&json!({ "strategy": "roundrobin", "maxRetries": 3 })));
    assert_eq!(value["strategy"], DEFAULT_STRATEGY);
    assert_eq!(value["maxRetries"], 3);
}

/// A retry bound of zero is meaningful ("never retry"), so it must survive, while a
/// negative one and a value past the limit must not.
#[test]
fn the_retry_bound_is_inclusive_at_both_ends() {
    assert_eq!(normalise(Some(&json!({ "maxRetries": 0 })))["maxRetries"], 0);
    assert_eq!(normalise(Some(&json!({ "maxRetries": MAX_RETRIES_LIMIT })))["maxRetries"], MAX_RETRIES_LIMIT);
    assert_eq!(normalise(Some(&json!({ "maxRetries": -1 })))["maxRetries"], DEFAULT_MAX_RETRIES);
    assert_eq!(normalise(Some(&json!({ "maxRetries": 2.5 })))["maxRetries"], DEFAULT_MAX_RETRIES);
    assert_eq!(normalise(Some(&json!({ "maxRetries": "2" })))["maxRetries"], DEFAULT_MAX_RETRIES);
}

/// A row that is not an object (an array, a bare string) is not a settings document.
#[test]
fn a_non_object_row_is_the_default() {
    for stored in [json!([]), json!("round_robin"), json!(null)] {
        assert_eq!(normalise(Some(&stored))["strategy"], DEFAULT_STRATEGY);
    }
}

/// Every offered option must be a spelling the engine actually parses, or the page
/// would let an operator pick something that silently routes as the default.
#[test]
fn every_offered_strategy_is_one_the_engine_understands() {
    let options = strategies();
    let list = options.as_array().expect("an array");
    assert_eq!(list.len(), 4);
    for option in list {
        let value = option["value"].as_str().expect("a value");
        assert!(known(value), "{value} is offered but the engine rejects it");
        assert!(!option["label"].as_str().unwrap_or_default().trim().is_empty(), "{value} has no label");
        assert!(
            !option["description"].as_str().unwrap_or_default().trim().is_empty(),
            "{value} has no description"
        );
    }
}

/// The default must be one of the options, or the select renders blank on a fresh
/// deployment.
#[test]
fn the_default_is_one_of_the_options() {
    let options = strategies();
    let has_default = options
        .as_array()
        .expect("an array")
        .iter()
        .any(|option| option["value"] == DEFAULT_STRATEGY);
    assert!(has_default, "{DEFAULT_STRATEGY} is not offered");
}

/// A typo'd strategy is not a strategy.
#[test]
fn an_unknown_spelling_is_refused() {
    assert!(!known("roundrobin"));
    assert!(!known(""));
    assert!(known("round_robin"));
    assert!(known("latency_optimized"));
}
