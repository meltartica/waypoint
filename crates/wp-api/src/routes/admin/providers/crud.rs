//! `GET /providers` — the registry, as the dashboard reads it.
//!
//! The catalogue is `wp-adapters`' and is serialised straight out: the web app must stop
//! keeping its own copy of a label and an endpoint table, so there is no second shaping step
//! here to drift from it. What this route adds is the one thing the registry cannot know:
//! how many accounts the instance holds per provider, which is what turns a static list into
//! a pool view.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use crate::routes::admin::gate::AccountsView;
use crate::routes::admin::respond::{ok_list, Reply};
use crate::state::AppState;

/// `/providers` reads.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/providers", get(list))
}

/// Per-provider account counts, one grouped read rather than one per provider.
const COUNTS: &str = "\
SELECT provider, count(*)::int8 AS total, count(*) FILTER (WHERE active)::int8 AS active \
FROM accounts GROUP BY provider";

/// The registry plus its account counts.
async fn list(_: AccountsView, State(state): State<Arc<AppState>>) -> Reply {
    let counts = sqlx::query_as::<_, (String, i64, i64)>(COUNTS)
        .fetch_all(&state.infra.pool)
        .await
        .unwrap_or_default();
    let rows = state
        .providers
        .registry
        .catalogue()
        .into_iter()
        .map(|entry| {
            let name = entry.name.as_str();
            let (total, active) = counts
                .iter()
                .find(|(provider, _, _)| provider == name)
                .map(|(_, total, active)| (*total, *active))
                .unwrap_or((0, 0));
            let mut value = serde_json::to_value(&entry).unwrap_or(Value::Null);
            if let Some(object) = value.as_object_mut() {
                object.insert("accounts".to_owned(), json!(total));
                object.insert("activeAccounts".to_owned(), json!(active));
            }
            value
        })
        .collect();
    Ok(ok_list(rows))
}
