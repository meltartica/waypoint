//! Model aliases: a stable name a client sends instead of a provider's model id.
//!
//! Ported from `apps/api/src/services/model-aliases.ts`.
//!
//! The problem is not convenience. A coding agent pins a model id in its own config,
//! and every copy of that id has to be edited when the id changes or when the
//! operator wants traffic to move elsewhere. An alias makes that one server-side edit.
//!
//! ## Three rules, and each one is a silent failure if skipped
//!
//! - **No alias→alias chain.** A cycle between two aliases is a routing deadlock and
//!   a silent one: resolution is one map lookup, so a chain is never followed and the
//!   request would resolve to a name that is not a model at all.
//! - **No alias shadowing a real model id.** If it does, which one wins depends on the
//!   order of a lookup the operator cannot see; the id is the more specific thing, so
//!   the alias is refused instead.
//! - **An unknown target is only a warning.** The price snapshot lags the upstream
//!   catalog, so a brand-new model id is legitimately unknown at write time. Refusing
//!   it would make the alias page unusable on the day a model ships.
//!
//! ## Aliases stay OUT of the catalogue
//!
//! [`super::build::build_model_catalog`] never sees this module's data, on purpose: an
//! alias in the catalogue would be a routable model with no price row, which is the
//! state `AGENTS.md` §11 trap 6 spends a paragraph warning about. They appear on
//! `/v1/models` as `owned_by: "waypoint"`, appended by the protocol surface.
//!
//! ## A provider pin is a filter with no fallback
//!
//! `fast` can mean "this model, on this provider", so the client neither knows nor
//! chooses the provider. A pin that fell back when that provider had no account would
//! be the opposite of what the operator asked for.

use std::collections::BTreeMap;

use serde_json::Value;
use wp_types::ProviderName;

/// The `system_settings` key the alias list is stored under.
pub const SETTING_KEY: &str = "model.aliases";

/// How many aliases may exist. The whole list is read on the request path and replaced
/// atomically, so it is bounded rather than unbounded.
pub const MAX_ALIASES: usize = 200;

/// One alias.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelAlias {
    /// The name a client sends.
    pub alias: String,
    /// The real model id it resolves to.
    pub target: String,
    /// Optional: send this alias' traffic to this provider only, with no fallback.
    pub provider: Option<ProviderName>,
    /// Optional note for the dashboard.
    pub description: Option<String>,
    /// Whether it resolves. Absent in the stored JSON means enabled.
    pub enabled: bool,
}

/// Why an alias list was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AliasFault {
    /// An alias points at another alias: a chain or a cycle.
    #[error(
        "\"{alias}\" points at \"{target}\", which is another alias. An alias must resolve to a real model id: chains and cycles are not followed."
    )]
    Chain {
        /// The alias being validated.
        alias: String,
        /// Its target.
        target: String,
    },
    /// An alias uses a real model id as its own name.
    #[error(
        "\"{alias}\" is also a real model id. Rename the alias, so it is unambiguous which one a request means."
    )]
    Shadow {
        /// The colliding alias.
        alias: String,
    },
}

/// Parse a stored alias list.
///
/// Malformed input is **ignored**, not fatal: refusing every request because one
/// stored row is wrong would turn a configuration typo into an outage, and the alias
/// page shows what was actually stored. A duplicate alias keeps the first, so an
/// appended duplicate cannot silently shadow the entry above it.
pub fn parse_aliases(stored: &Value) -> Vec<ModelAlias> {
    let parsed: Value = match stored {
        // The column is JSON, but a value written through raw SQL can arrive as text.
        Value::String(text) => match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return Vec::new(),
        },
        other => other.clone(),
    };
    let Some(list) = parsed.as_array() else {
        return Vec::new();
    };

    let mut out: Vec<ModelAlias> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for raw in list {
        let Some(row) = raw.as_object() else {
            continue;
        };
        let alias = row
            .get("alias")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        let target = row
            .get("target")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if alias.is_empty() || target.is_empty() {
            continue;
        }
        let lowered = alias.to_lowercase();
        if seen.contains(&lowered) {
            continue;
        }
        seen.push(lowered);
        out.push(ModelAlias {
            alias: alias.to_owned(),
            target: target.to_owned(),
            provider: row
                .get("provider")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .and_then(|name| name.parse::<ProviderName>().ok()),
            description: row
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_owned),
            // Absent means enabled: an alias that exists should resolve, and requiring
            // a second flag to make it work would be a trap.
            enabled: row.get("enabled").and_then(Value::as_bool) != Some(false),
        });
        if out.len() >= MAX_ALIASES {
            break;
        }
    }
    out
}

/// The alias table, keyed case-insensitively.
///
/// Case-insensitive because a model id is: two aliases differing only in case would be
/// one entry to the client and two rows in the editor.
pub fn index(aliases: &[ModelAlias]) -> BTreeMap<String, ModelAlias> {
    aliases
        .iter()
        .map(|alias| (alias.alias.to_lowercase(), alias.clone()))
        .collect()
}

/// What a client's model string means, or `None` when it is not an enabled alias.
///
/// One map lookup and no database work: the common case is "not an alias", and it must
/// stay free.
pub fn resolve<'a>(
    index: &'a BTreeMap<String, ModelAlias>,
    model: &str,
) -> Option<&'a ModelAlias> {
    index
        .get(&model.to_lowercase())
        .filter(|alias| alias.enabled)
}

/// Validate a proposed alias list against the models this gateway knows.
///
/// The only hard rules are the chain and the shadow. A target that is not a known
/// model is **not** an error — the price snapshot lags the catalog, so a new id is
/// legitimately unknown when the alias is written.
pub fn validate_aliases(
    aliases: &[ModelAlias],
    known_models: &[String],
) -> Result<(), AliasFault> {
    let names: Vec<String> = aliases.iter().map(|alias| alias.alias.to_lowercase()).collect();
    let models: Vec<String> = known_models.iter().map(|id| id.to_lowercase()).collect();
    for alias in aliases {
        let target = alias.target.to_lowercase();
        if names.contains(&target) {
            return Err(AliasFault::Chain {
                alias: alias.alias.clone(),
                target: alias.target.clone(),
            });
        }
        if models.contains(&alias.alias.to_lowercase()) {
            return Err(AliasFault::Shadow {
                alias: alias.alias.clone(),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
