//! The operator surfaces that are one list and one write each: MCP registrations, the audit
//! trail, webhooks, usage analytics, the prompt cache, replay, routing and aliases, tenants.
//!
//! Grouped because each is a handful of handlers over a table whose policy lives in another
//! crate (`wp-features` for MCP and cache, `wp-admin` for analytics and aliases). The
//! invariants this module tree owns are values, not comments:
//!
//! - **MCP**: `enabled` and `invocable` are separate decisions (`invocable` defaults to
//!   **false**), and a **connection** change clears stored health while a rename or a toggle
//!   must not ([`mcp::connection_changed`]).
//! - **No response carries a stored secret**: a webhook answers `hasSecret` only, and an
//!   audit entry records a key **prefix** ([`webhooks::webhook_json`],
//!   [`audit::ai_key_prefix`]).
//! - **The prompt cache's saving is weighted by hits**: `saved_usd` is per entry, so the
//!   overview reports the store's own figures ([`usage::cache_overview`]).
//!
//! The audit trail has **no write or delete route**, by design: a log an operator can edit is
//! not evidence.
//!
//! ## Six files, one per table
//!
//! `mcp`, `audit`, `webhooks`, `usage` (requests, tokens, cache, replay), `system` (routing,
//! aliases, the instance cap, the caller's capabilities) and `tenants`. The split is by the
//! table a handler writes, which is also the unit an operator thinks in — not a line count.

use std::sync::Arc;

use axum::routing::{get, patch, post, put};
use axum::Router;

use crate::state::AppState;

mod analytics_payload;
mod cache_admin;
mod audit;
mod mcp;
mod mcp_probe;
mod routing_payload;
mod system;
mod tenants;
mod usage;
mod webhooks;

/// Every operator surface in this module tree.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        // MCP: `check-all` before `{id}`, or it is read as a slug (`AGENTS.md` §11 trap 13).
        .route("/mcp/check-all", post(mcp_probe::check_all))
        .route("/mcp", get(mcp::list).post(mcp::create))
        .route("/mcp/{id}", patch(mcp::update).delete(mcp::remove))
        .route("/mcp/{id}/probe", post(mcp_probe::probe))
        .route("/audit", get(audit::list))
        .route("/audit/facets", get(audit::facets))
        .route("/webhooks/events", get(webhooks::events))
        .route("/webhooks", get(webhooks::list).post(webhooks::create))
        .route("/webhooks/{id}", patch(webhooks::update).delete(webhooks::remove))
        .route("/webhooks/{id}/test", post(webhooks::test))
        .route("/tokens/analytics", get(usage::tokens_analytics))
        .route("/tokens/requests", get(usage::tokens_requests))
        .route("/tokens/export", get(usage::tokens_export))
        .route("/cache", get(cache_admin::cache_overview).delete(cache_admin::cache_purge))
        .route("/cache/sweep", post(cache_admin::cache_sweep))
        .route("/requests/{id}/replayable", get(usage::replay_check))
        .route("/requests/{id}/replay", post(usage::replay_run))
        .route("/system/capabilities", get(system::capabilities))
        .route("/system/budget", get(system::instance_budget).put(system::instance_cap))
        .route("/system/routing", get(system::routing_get).put(system::routing_put))
        .route("/system/aliases", get(system::aliases_get).put(system::aliases_put))
        .route("/system/aliases/check", get(system::aliases_check))
        .route("/system/aliases/providers", get(system::alias_providers))
        .route("/tenants", get(tenants::list).post(tenants::create))
        .route("/tenants/{id}", patch(tenants::update).delete(tenants::remove))
        .route("/tenants/{id}/users/{userId}", put(tenants::assign_user))
        .route("/tenants/{id}/accounts/{accountId}", put(tenants::assign_account))
}
