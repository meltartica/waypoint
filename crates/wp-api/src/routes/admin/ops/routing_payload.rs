//! What the routing page needs, in one payload.
//!
//! Three things have to agree for that page to work, and each of them was missing:
//!
//! - **The stored settings**, read from the key the rest of the stack writes. It was
//!   `routing.policy` here and `routing.instance` everywhere else, so an operator's
//!   saved choice was invisible to the page that changes it — non-idiomatic settings
//!   name drift, which no compiler and no test caught because both sides were strings.
//! - **The strategies**, with the label and the sentence that explain each. The engine
//!   accepts five spellings ([`wp_types::RoutingStrategy`]) but the page offers four:
//!   `weighted` exists in the type and is not an option an operator can pick, exactly
//!   as in `apps/api/src/services/routing.ts`.
//! - **Per-account priorities**, so the page can show what choosing `priority` will
//!   actually do without a second request. `Account.priority` is the strategy's only
//!   input, and an operator deciding between strategies cannot judge that from a name.
//!
//! The defaults matter as much as the values: `round_robin` and two retries are the
//! behaviour every deployment already had, so a missing row must produce them rather
//! than an empty form (`AGENTS.md` §6, "making something configurable must not change
//! what it does").

use serde_json::{json, Value};
use sqlx::PgPool;

use crate::error::ApiError;

/// Where the routing document lives.
///
/// `system_settings`, not the registry: it is a structure a router reads, not a scalar
/// with bounds (`AGENTS.md` §8). Shared with the write path so the two cannot drift.
pub(super) const ROUTING_KEY: &str = "routing.instance";

/// The behaviour before routing was configurable.
pub(super) const DEFAULT_STRATEGY: &str = "round_robin";

/// Retries *within* one account on a transient error, which is not "accounts tried".
pub(super) const DEFAULT_MAX_RETRIES: i64 = 2;

/// The bound the TS schema enforced (`MAX_RETRIES_LIMIT`).
pub(super) const MAX_RETRIES_LIMIT: i64 = 5;

const READ_SQL: &str = "SELECT value FROM system_settings WHERE key = $1";

const ACCOUNTS_SQL: &str = "SELECT id, provider, nickname, priority FROM accounts \
                            WHERE active ORDER BY priority ASC, provider ASC";

/// The four strategies the page offers, with their copy.
///
/// Verbatim from `apps/api/src/services/routing.ts`. `weighted` is deliberately absent:
/// it is routable in the engine but has no UI entry, and listing it here would put a
/// choice in front of an operator that the TS dashboard never offered.
pub(super) fn strategies() -> Value {
    json!([
        {
            "value": "round_robin",
            "label": "Round robin (default)",
            "description": "Spread requests across capable accounts in turn, ignoring priority.",
        },
        {
            "value": "priority",
            "label": "Account priority",
            "description": "Lowest priority number first. Equal numbers take turns.",
        },
        {
            "value": "cost_optimized",
            "label": "Cheapest first",
            "description": "Cheapest listed price first, from the models.dev catalog.",
        },
        {
            "value": "latency_optimized",
            "label": "Fastest first",
            "description": "Fastest measured latency over the last 24 hours.",
        },
    ])
}

/// A stored document reduced to the two fields that mean something.
///
/// Per field, not all-or-nothing: a row written by an older build may carry a strategy
/// this build knows and a retry count it does not, and resetting the strategy because
/// the number was malformed would silently reorder production traffic.
pub(super) fn normalise(stored: Option<&Value>) -> Value {
    let object = stored.filter(|value| value.is_object());
    let strategy = object
        .and_then(|value| value.get("strategy"))
        .and_then(Value::as_str)
        .filter(|name| known(name))
        .unwrap_or(DEFAULT_STRATEGY);
    let retries = object
        .and_then(|value| value.get("maxRetries"))
        .and_then(Value::as_i64)
        .filter(|count| (0..=MAX_RETRIES_LIMIT).contains(count))
        .unwrap_or(DEFAULT_MAX_RETRIES);
    json!({ "strategy": strategy, "maxRetries": retries })
}

/// Is this a spelling the engine understands?
///
/// Asked of the enum rather than of a second list: a string the parser rejects would be
/// stored happily and then routed as the default, which reads as a setting that does
/// nothing.
pub(super) fn known(strategy: &str) -> bool {
    serde_json::from_value::<wp_types::RoutingStrategy>(Value::String(strategy.to_owned())).is_ok()
}

/// The routing document plus the two things the page needs beside it.
pub(super) async fn payload(pool: &PgPool) -> Result<Value, ApiError> {
    let stored: Option<Value> = sqlx::query_scalar(READ_SQL)
        .bind(ROUTING_KEY)
        .fetch_optional(pool)
        .await?;
    let mut document = normalise(stored.as_ref());
    document["strategies"] = strategies();
    document["accounts"] = accounts(pool).await?;
    Ok(document)
}

/// Every active account, in the order the `priority` strategy would take them.
async fn accounts(pool: &PgPool) -> Result<Value, ApiError> {
    let rows = sqlx::query_as::<_, (String, String, Option<String>, i32)>(ACCOUNTS_SQL)
        .fetch_all(pool)
        .await?;
    Ok(Value::Array(
        rows.into_iter()
            .map(|(id, provider, nickname, priority)| {
                json!({ "id": id, "provider": provider, "nickname": nickname, "priority": priority })
            })
            .collect(),
    ))
}

#[cfg(test)]
mod tests;
