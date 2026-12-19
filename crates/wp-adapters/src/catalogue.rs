//! Reading a provider's `/models` payload.
//!
//! Ported from the envelope handling in `apps/api/src/routes/providers.ts`
//! (`fetchModelsFromProvider`), which is where the shapes actually differ. Three envelopes
//! exist and each one breaks a naive reader:
//!
//! ```text
//! {data:[{id}]}                  OpenAI, Groq, DeepSeek, Mistral, Anthropic, OpenCode
//! {models:[{slug, display_name}]} Codex — reading `data[].id` yields [] with HTTP 200,
//!                                 which surfaced as "Synced 0 models"
//! [{id, policy, capabilities}]    Copilot — a BARE ARRAY of rich rows, not an envelope
//! {models:[{name:"models/x"}]}    Gemini — the routable id is `name` minus the prefix
//! ```
//!
//! ## A catalogue is not an entitlement list (AGENTS.md trap 24)
//!
//! Listed is not the same as served. Copilot lists 56 models of which only the `gpt-4o`
//! family actually answered, and **both** `policy.state: "enabled"` and rows with no policy
//! returned 400 because the account's plan did not cover them. So rows are dropped only when
//! the provider says the row is unusable — never because they are absent from some other
//! list — and nothing here infers capability from presence. The Test button is the only
//! truthful check.
//!
//! The drops, each learned from the source:
//!
//! - `policy.state == "disabled"`: the owner has not opted in, and such a model answers
//!   `400 model_not_supported` until they do. Self-correcting: enabling it flips the state
//!   and the next sync picks it up.
//! - `supported_in_api == false` (Codex): not callable at all. Do **not** drop
//!   `visibility == "hide"`: live Codex free accounts answer hidden rows like
//!   `gpt-5.6-terra` and `gpt-reserve` with a normal one-token completion;
//!   visibility is UI placement, not entitlement. The Check button is the only
//!   truthful entitlement probe.
//! - `capabilities.type` present and not `"chat"` (Copilot): capability-driven rather than an
//!   id allowlist, so a newly entitled model appears with no code change.
//! - an id containing `embedding`: the only judgement available where the provider says
//!   nothing better, and an embedding model cannot answer a chat request.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::spec::DiscoveryKind;

/// One row from a provider catalogue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListedModel {
    /// The routable id.
    pub id: String,
}

/// True when a catalogue row is explicitly switched off by its owner.
pub fn is_disabled(row: &Value) -> bool {
    row.pointer("/policy/state").and_then(Value::as_str) == Some("disabled")
}

/// True when a row cannot serve a chat request.
fn is_unservable(row: &Value) -> bool {
    if is_disabled(row) {
        return true;
    }
    if row.get("supported_in_api").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    if let Some(kind) = row.pointer("/capabilities/type").and_then(Value::as_str) {
        if !kind.is_empty() && kind != "chat" {
            return true;
        }
    }
    row_id(row).is_some_and(|id| id.to_ascii_lowercase().contains("embedding"))
}

/// The routable id of one row.
///
/// `id`, then `slug` (Codex), then `name` (Gemini), with Gemini's `models/` prefix stripped:
/// sending `models/gemini-2.5-pro` back as a model id is a 404.
fn row_id(row: &Value) -> Option<String> {
    let raw = row
        .get("id")
        .or_else(|| row.get("slug"))
        .or_else(|| row.get("name"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let id = raw.strip_prefix("models/").unwrap_or(raw);
    (!id.is_empty()).then(|| id.to_owned())
}

/// The rows of any of the three envelopes.
fn rows(payload: &Value) -> Vec<&Value> {
    match payload {
        Value::Array(rows) => rows.iter().collect(),
        Value::Object(map) => {
            let mut out = Vec::new();
            for key in ["data", "models"] {
                if let Some(Value::Array(rows)) = map.get(key) {
                    out.extend(rows.iter());
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

/// Read the routable ids out of a `/models` payload.
pub fn catalogue_ids(payload: &Value) -> Vec<String> {
    rows(payload)
        .into_iter()
        .filter(|row| !is_unservable(row))
        .filter_map(row_id)
        .collect()
}

/// Parse a catalogue payload for a declarative discovery kind.
///
/// [`DiscoveryKind::Custom`] has no data shape to read and returns nothing: those providers
/// fetch their catalogue with a minted credential or a required query parameter, which is
/// code, not data.
pub fn parse_catalogue(kind: &DiscoveryKind, payload: &Value) -> Vec<ListedModel> {
    match kind {
        DiscoveryKind::Bearer { .. }
        | DiscoveryKind::XApiKey { .. }
        | DiscoveryKind::QueryKey { .. } => catalogue_ids(payload)
            .into_iter()
            .map(|id| ListedModel { id })
            .collect(),
        DiscoveryKind::Custom => Vec::new(),
    }
}
