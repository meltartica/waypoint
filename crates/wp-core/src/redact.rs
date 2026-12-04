//! Secret-shaped field detection for the audit diff.
//!
//! Ported from `apps/api/src/services/audit.ts` (`SECRET_FIELDS`, `isSecretField`,
//! `redactValue`, `diff`). The audit trail records **who changed what**, and
//! `changes` is rendered in a dashboard and readable by anyone holding the
//! permission — so a field whose name looks like a credential is recorded as
//! *changed*, never as a value, on **both** sides. The "from" side is just as
//! sensitive as the "to" side.
//!
//! ## Specific substrings, not a loose list
//!
//! The first TS version matched `session` and `token`. That redacted
//! `maxSessions` — a real setting whose change then looked like a credential
//! rotation — and would have redacted `maxOutputTokens`, so a change to a token
//! **budget** would have been recorded as `[redacted] → [redacted]` and the
//! operator could not tell a limit change from a key rotation.
//!
//! The needles below are credential-shaped and cannot collide with a counter:
//! they all name a thing you would never put a number in. Matching is
//! case-insensitive and by substring, so `apiKeyHash`, `sessionCookie` and
//! `passwordEncrypted` are covered without an exhaustive list that goes stale the
//! moment a provider adds a credential field.
//!
//! ## Why the diff walks `before` as well
//!
//! Two bugs lived in `diff`, both silent:
//!
//! - A whole-record **deletion** returned `null`, so exactly the case where the
//!   trail matters most — nobody can inspect a row that no longer exists — was
//!   recorded as nothing.
//! - A field **removed while another changed** fell through: an update that cleared
//!   an endpoint while renaming an account recorded the rename and said nothing
//!   about the endpoint going away. A trail that reports part of a change reads as
//!   complete, which is worse than one that reports none.

use serde_json::{Map, Value};

/// What a redacted value is replaced with.
pub const REDACTED: &str = "[redacted]";

/// Field-name substrings whose **values** are never recorded. See the module docs
/// for why these and not `token`/`session`.
pub const SECRET_SUBSTRINGS: &[&str] = &[
    "apikey",
    "keyhash",
    "secret",
    "password",
    "cookie",
    "credential",
    "signature",
    "authorization",
    "privatekey",
    "accesstoken",
    "refreshtoken",
    "sessiontoken",
    "sessioncookie",
    "oauthcode",
    "encrypted",
];

/// Whether a field's value must never be recorded.
pub fn is_secret_field(name: &str) -> bool {
    let lowered = name.to_ascii_lowercase();
    SECRET_SUBSTRINGS
        .iter()
        .any(|needle| lowered.contains(needle))
}

/// Replace a secret value; pass anything else through unchanged.
pub fn redact_value(field: &str, value: &Value) -> Value {
    if is_secret_field(field) && !value.is_null() {
        return Value::String(REDACTED.to_owned());
    }
    value.clone()
}

/// One field's change.
fn change(from: Value, to: Value) -> Value {
    let mut entry = Map::new();
    entry.insert("from".to_owned(), from);
    entry.insert("to".to_owned(), to);
    Value::Object(entry)
}

/// Field-level diff between two versions of a row, or `None` when nothing changed.
///
/// Only fields whose value actually changed are returned, so an update that sets
/// the same values is not recorded as a change — which is what makes the log
/// readable. A field absent from `after` (but present in `before`) is recorded as
/// removed.
pub fn diff(
    before: Option<&Map<String, Value>>,
    after: Option<&Map<String, Value>>,
) -> Option<Map<String, Value>> {
    let Some(after) = after else {
        // A deletion has no "after": describe what was REMOVED.
        let before = before?;
        let removed: Map<String, Value> = before
            .iter()
            .map(|(field, value)| {
                (
                    field.clone(),
                    change(redact_value(field, value), Value::Null),
                )
            })
            .collect();
        return (!removed.is_empty()).then_some(removed);
    };

    let mut changes = Map::new();
    if let Some(before) = before {
        for (field, value) in before {
            if after.contains_key(field) {
                continue;
            }
            changes.insert(
                field.clone(),
                change(redact_value(field, value), Value::Null),
            );
        }
    }
    for (field, value) in after {
        // An absent `before` side compares as JSON null, as the TS version did.
        let previous = before
            .and_then(|map| map.get(field))
            .unwrap_or(&Value::Null);
        if is_secret_field(field) {
            // Recorded as a change without either side's value — and only when it
            // actually changed, or every save of a form with a key field would
            // look like a rotation.
            if previous != value {
                changes.insert(
                    field.clone(),
                    change(
                        Value::String(REDACTED.to_owned()),
                        Value::String(REDACTED.to_owned()),
                    ),
                );
            }
            continue;
        }
        if previous != value {
            changes.insert(field.clone(), change(previous.clone(), value.clone()));
        }
    }
    (!changes.is_empty()).then_some(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn object(value: Value) -> Map<String, Value> {
        value.as_object().cloned().expect("object")
    }

    /// **The invariant.** A counter whose name merely contains `session` or
    /// `token` is a setting, not a credential. Redacting `maxSessions` made a
    /// settings change look like a key rotation; redacting `maxOutputTokens`
    /// would hide a budget change entirely.
    #[test]
    fn a_counter_named_like_a_credential_is_not_redacted() {
        assert!(!is_secret_field("maxSessions"));
        assert!(!is_secret_field("maxOutputTokens"));
        assert!(!is_secret_field("sessionRetention"));

        let before = object(json!({ "maxSessions": 3, "maxOutputTokens": 4096 }));
        let after = object(json!({ "maxSessions": 5, "maxOutputTokens": 8192 }));
        let changes = diff(Some(&before), Some(&after)).expect("two changes");
        assert_eq!(changes["maxSessions"], json!({ "from": 3, "to": 5 }));
        assert_eq!(
            changes["maxOutputTokens"],
            json!({ "from": 4096, "to": 8192 })
        );
    }

    /// **The invariant.** A real credential field is redacted on both sides, while
    /// still being recorded as *changed* — the audit trail must show that a key was
    /// rotated without showing either key.
    #[test]
    fn a_credential_shaped_field_is_redacted_on_both_sides() {
        for field in ["apiKey", "apiKeyHash", "sessionCookie", "passwordEncrypted"] {
            assert!(is_secret_field(field), "{field} should be secret-shaped");
            let before = object(json!({ field: "sk-old" }));
            let after = object(json!({ field: "sk-new" }));
            let changes = diff(Some(&before), Some(&after)).expect("one change");
            assert_eq!(
                changes[field],
                json!({ "from": "[redacted]", "to": "[redacted]" })
            );
            assert!(!changes[field].to_string().contains("sk-"));
        }
    }

    /// A secret that did **not** change is not a change. Without this, every save
    /// of a form that carries a key field would read as a rotation, which is how an
    /// operator learns to ignore the trail.
    #[test]
    fn an_unchanged_secret_is_not_recorded() {
        let before = object(json!({ "apiKey": "sk-same", "name": "main" }));
        let after = object(json!({ "apiKey": "sk-same", "name": "main" }));
        assert_eq!(diff(Some(&before), Some(&after)), None);
        let renamed = object(json!({ "apiKey": "sk-same", "name": "renamed" }));
        let changes = diff(Some(&before), Some(&renamed)).expect("one change");
        assert_eq!(changes.len(), 1);
        assert!(changes.contains_key("name"));
    }

    /// A denial of the entire deletion case: with `after: None` the entries must
    /// describe what was removed, redacted where secret-shaped. The first version
    /// returned `null` here, leaving a delete with no diff at all.
    #[test]
    fn a_deletion_records_what_was_removed() {
        let before = object(json!({ "name": "main", "apiKey": "sk-old" }));
        let changes = diff(Some(&before), None).expect("removals");
        assert_eq!(changes["name"], json!({ "from": "main", "to": null }));
        assert_eq!(
            changes["apiKey"],
            json!({ "from": "[redacted]", "to": null })
        );
        assert_eq!(diff(None, None), None);
    }

    /// A field cleared while another changed must both be recorded: the trail
    /// silently omitting the endpoint removal made a partial diff read as complete.
    #[test]
    fn a_field_removed_by_a_partial_update_is_still_recorded() {
        let before = object(json!({ "name": "main", "endpoint": "https://a.example" }));
        let after = object(json!({ "name": "renamed" }));
        let changes = diff(Some(&before), Some(&after)).expect("two changes");
        assert_eq!(
            changes["endpoint"],
            json!({ "from": "https://a.example", "to": null })
        );
        assert_eq!(changes["name"], json!({ "from": "main", "to": "renamed" }));
    }

    /// `redact_value` is the single-value form the routes use for one field, and a
    /// null stays null: "was set, now cleared" must not render as `[redacted]`.
    #[test]
    fn a_null_secret_stays_null_and_a_value_becomes_redacted() {
        assert_eq!(redact_value("apiKey", &Value::Null), Value::Null);
        assert_eq!(
            redact_value("apiKey", &json!("sk-live")),
            json!("[redacted]")
        );
        assert_eq!(redact_value("name", &json!("main")), json!("main"));
    }
}
