//! `GET /oauth/{provider}/method` — which flow a provider's credential comes from.
//!
//! Read from the registry, so the dashboard keeps no second copy of it: a provider added to
//! `packages/adapters`' successor (`wp-adapters::providers`) appears here without an edit.

use std::sync::Arc;

use axum::extract::{Path, State};
use serde_json::json;

use crate::routes::admin::gate::AccountsView;
use crate::routes::admin::providers::models_list::provider_of;
use crate::routes::admin::respond::{ok, Reply};
use crate::state::AppState;

/// `api_key`, `oauth`, `unknown`, or `none` for an id the registry does not know.
pub(crate) async fn method(
    _: AccountsView,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
) -> Reply {
    let provider = provider_of(&provider)?;
    let entry = state
        .providers
        .registry
        .catalogue()
        .into_iter()
        .find(|entry| entry.name == provider);
    let Some(entry) = entry else {
        return Ok(ok(json!({ "provider": provider.as_str(), "method": "none" })));
    };
    // `CredentialKind` is `wp-adapters`': the wire spelling is derived rather than restated, so a
    // new kind appears in the dashboard without touching this file.
    let kind = serde_json::to_value(entry.r#type).unwrap_or_else(|_| json!("unknown"));
    let method = match kind.as_str() {
        Some("oauth") => "oauth",
        Some("api_key") => "api_key",
        _ => "unknown",
    };
    Ok(ok(json!({
        "provider": provider.as_str(),
        "label": entry.label,
        "method": method,
        "defaultEndpoint": entry.default_endpoint,
        "endpoints": entry.endpoints,
    })))
}
