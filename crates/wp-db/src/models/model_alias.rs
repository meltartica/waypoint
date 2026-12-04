//! Model aliases: a stable name a client sends instead of a real model id.
//!
//! ## There is no `model_aliases` table, and that is not an omission
//!
//! The Prisma schema has 30 models and none of them is an alias. Aliases live in
//! **`system_settings`** under the key `model.aliases`, as a JSON array, because an
//! alias is an instance-wide routing decision rather than a row with an identity
//! and a lifetime. Reproducing that here means this module is a *typed view* over one
//! `system_settings` row, not a table: [`ModelAlias`] is the element type, and the
//! store/load helpers in `queries` go through `SystemSettingRow`.
//!
//! Two rules the shape cannot express and the validator must, both because they are
//! silent failures rather than errors:
//!
//! - **No alias may point at another alias.** A cycle deadlocks routing with no
//!   message at all.
//! - **No alias may shadow a real model id.** Which one wins would depend on an
//!   invisible order.
//!
//! A pin to a provider is a **filter with no fallback**: "run this on Anthropic"
//! must fail loudly rather than quietly running somewhere else.

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::types::JsonColumn;
use wp_types::ProviderName;

/// The `system_settings` key holding the alias array.
pub const SETTING_KEY: &str = "model.aliases";

/// How many aliases one instance may hold. The cap exists because the reader
/// builds an index from this array on every cache fill.
pub const MAX_ALIASES: usize = 200;

/// One alias, as stored in the `model.aliases` JSON array.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelAlias {
    /// The name a client sends.
    pub alias: String,
    /// The real model id it resolves to. Replaces the id **before** capability
    /// narrowing, pricing and the request row, so every reader downstream sees the
    /// real id.
    pub target: String,
    /// Optional provider pin. A filter with no fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderName>,
    /// Free text shown in the dashboard.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Whether the alias is in force. A disabled alias is kept so the mapping is
    /// not lost.
    pub enabled: bool,
}

impl ModelAlias {
    /// Whether a model id claimed by this alias should route with it.
    ///
    /// Both the alias and its target are acceptable for `allowedModels`, which is
    /// the caller's job; this only answers the pin question.
    #[must_use]
    pub fn matches_provider(&self, provider: ProviderName) -> bool {
        match self.provider {
            Some(pin) => pin == provider,
            None => true,
        }
    }
}

/// Parse the stored column into aliases.
///
/// A malformed stored value yields an empty list rather than an error, matching the
/// service it came from: refusing every request because one alias row is wrong
/// turns a configuration typo into an outage, and the alias page shows what was
/// actually stored. That is the opposite of the choice made for a spend cap, and
/// the difference is deliberate — a wrong alias makes one model unreachable, a
/// wrong cap silently bills someone.
#[must_use]
pub fn parse_aliases(stored: &JsonColumn<serde_json::Value>) -> Vec<ModelAlias> {
    let Some(raw) = stored.value() else {
        return Vec::new();
    };
    match serde_json::from_value::<Vec<ModelAlias>>(raw.clone()) {
        Ok(aliases) => aliases.into_iter().take(MAX_ALIASES).collect(),
        Err(_) => Vec::new(),
    }
}

/// Validate a candidate list before it is stored.
///
/// Rejects the two silent failures named in the module doc, and the cap. Returns
/// the offending alias so the route can name it in a 400 rather than refusing an
/// anonymous "invalid aliases".
pub fn validate(aliases: &[ModelAlias], real_model_ids: &[String]) -> Result<()> {
    use crate::error::Error;

    if aliases.len() > MAX_ALIASES {
        return Err(Error::InvalidValue {
            what: "model.aliases (more than the cap)",
            value: MAX_ALIASES.to_string(),
        });
    }
    for candidate in aliases {
        let points_at_alias = aliases
            .iter()
            .any(|other| other.alias == candidate.target);
        if points_at_alias {
            return Err(Error::InvalidValue {
                what: "model.aliases (chained alias)",
                value: candidate.alias.clone(),
            });
        }
        if real_model_ids.iter().any(|id| id == &candidate.alias) {
            return Err(Error::InvalidValue {
                what: "model.aliases (shadows a real model id)",
                value: candidate.alias.clone(),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alias(name: &str, target: &str) -> ModelAlias {
        ModelAlias {
            alias: name.into(),
            target: target.into(),
            provider: None,
            description: None,
            enabled: true,
        }
    }

    /// A malformed stored array is ignored, not fatal: an alias typo must not take
    /// the gateway down.
    #[test]
    fn a_malformed_stored_value_yields_no_aliases() {
        assert!(parse_aliases(&JsonColumn::absent()).is_empty());
        assert!(parse_aliases(&JsonColumn::json_null()).is_empty());
        assert!(parse_aliases(&JsonColumn::value_of(serde_json::json!({"not": "a list"}))).is_empty());
    }

    /// A stored array round-trips through the typed view.
    #[test]
    fn a_stored_array_parses_back_to_aliases() {
        let stored = JsonColumn::value_of(serde_json::json!([
            {"alias": "fast", "target": "gpt-4o-mini", "enabled": true},
        ]));
        let parsed = parse_aliases(&stored);
        assert_eq!(parsed, vec![alias("fast", "gpt-4o-mini")]);
    }

    /// A cycle in the alias graph deadlocks routing with no message, so it is
    /// rejected at write time.
    #[test]
    fn a_chained_alias_is_rejected() {
        let list = vec![alias("a", "b"), alias("b", "a")];
        let err = validate(&list, &[]).unwrap_err();
        assert!(err.to_string().contains("chained alias"));
    }

    /// Shadowing a real id makes "which one wins" depend on an invisible order.
    #[test]
    fn an_alias_shadowing_a_real_model_is_rejected() {
        let list = vec![alias("gpt-4o", "gpt-4o-mini")];
        let err = validate(&list, &["gpt-4o".to_string()]).unwrap_err();
        assert!(err.to_string().contains("shadows"));
        assert!(validate(&[alias("fast", "gpt-4o-mini")], &["gpt-4o".to_string()]).is_ok());
    }

    /// A provider pin is a filter: an alias pinned to one provider must not match
    /// another, or "run this on Anthropic" silently runs elsewhere.
    #[test]
    fn a_provider_pin_is_a_filter_with_no_fallback() {
        let mut pinned = alias("claude", "claude-3-5-sonnet");
        pinned.provider = Some(ProviderName::Anthropic);
        assert!(pinned.matches_provider(ProviderName::Anthropic));
        assert!(!pinned.matches_provider(ProviderName::Openai));
        assert!(alias("any", "gpt-4o").matches_provider(ProviderName::Groq));
    }
}
