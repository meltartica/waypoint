//! The route table: every method, path and declared permission in this subtree, as data.
//!
//! Split from `admin/mod.rs` at the 300-line budget, and the split is along the seam the
//! module already had: `mod.rs` is **composition** (which router is merged, in what order),
//! this file is the **inventory** the tests fire at a real router.
//!
//! ## Why a table and not a comment
//!
//! `AGENTS.md` §7 wants both reads and writes gated. A table a test can iterate is the
//! difference between that being a rule and being a habit: `super::coverage` fires every row
//! with a caller that holds every permission **but** the one the row declares, so a route
//! whose handler forgot its gate fails, and a route served without a row fails
//! `the_route_table_covers_every_documented_dashboard_prefix`.
//!
//! ## `gate: None` is a decision, not an omission
//!
//! Five families declare no permission: the caller's own preferences (`/settings`), their
//! conversations, the person-shaped context (`/personalization`, `/memories`, `/knowledge`,
//! `/skills`, `/quick-answers`, `/scheduled-tasks`) and `/system/capabilities`. Each is a
//! surface where the row is the caller's own, so a permission would either be held by every
//! signed-in account (and gate nothing) or lock a viewer out of their own things.

use wp_types::permissions::Permission;

/// One route this subtree serves, declared as a value.
///
/// `gate` is the permission the TypeScript route passes to `requirePermission`, and
/// `None` only where it declares none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // read by the tests, whose assertions are the reason it exists
pub(crate) struct Served {
    /// The HTTP method, uppercase.
    pub method: &'static str,
    /// The route template, with axum's `{param}` spelling.
    pub path: &'static str,
    /// The permission the handler demands, or `None` for JWT-only.
    pub gate: Option<Permission>,
}

/// Shorthand for the table below, so a row is one line.
#[allow(dead_code)]
pub(crate) const fn r(method: &'static str, path: &'static str, gate: Option<Permission>) -> Served {
    Served { method, path, gate }
}

use Permission::{
    AccountsManage, AccountsView, McpManage, McpView, ModelsManage, ModelsView, PricesSync,
    QuotaView, RolesManage, SettingsManage, UsageView, UsersManage, UsersView,
};

/// Every route in `admin/**`, in mount order.
#[allow(dead_code)]
pub(crate) const ROUTES: &[Served] = &[
    // accounts + credential tests
    r("GET", "/accounts", Some(AccountsView)),
    r("POST", "/accounts", Some(AccountsManage)),
    r("POST", "/accounts/bulk", Some(AccountsManage)),
    r("PATCH", "/accounts/{id}", Some(AccountsManage)),
    r("PATCH", "/accounts/{id}/toggle", Some(AccountsManage)),
    r("POST", "/accounts/{id}/test", Some(AccountsManage)),
    r("DELETE", "/accounts/{id}", Some(AccountsManage)),
    // providers: the per-provider model list, its sync and its test button
    r("GET", "/providers", Some(AccountsView)),
    r("GET", "/providers/{provider}/models", Some(ModelsView)),
    r("POST", "/providers/{provider}/models/sync", Some(AccountsManage)),
    r("POST", "/providers/{provider}/models/test", Some(AccountsManage)),
    // oauth flows: credentials, so the same gate as the pool they land in
    r("GET", "/oauth/{provider}/method", Some(AccountsView)),
    r("POST", "/oauth/{provider}/renew", Some(AccountsManage)),
    r("POST", "/oauth/github_copilot/device", Some(AccountsManage)),
    r("POST", "/oauth/github_copilot/poll", Some(AccountsManage)),
    r("POST", "/oauth/codex/start-callback-server", Some(AccountsManage)),
    r("POST", "/oauth/codex/poll-callback", Some(AccountsManage)),
    r("GET", "/oauth/codex/callback-status", Some(AccountsView)),
    r("POST", "/oauth/codex/import", Some(AccountsManage)),
    r("GET", "/quota", Some(QuotaView)),
    // the admin model table and its switch
    r("GET", "/models", Some(ModelsView)),
    r("POST", "/models/toggle", Some(ModelsManage)),
    // the price snapshot: readable by any session, refreshed by `prices.sync`
    r("GET", "/prices", None),
    r("POST", "/prices/sync", Some(PricesSync)),
    // users, roles and their guards. Roles first: `/roles` must not be an id.
    r("GET", "/users/roles", Some(UsersView)),
    r("POST", "/users/roles", Some(RolesManage)),
    r("PATCH", "/users/roles/{id}", Some(RolesManage)),
    r("DELETE", "/users/roles/{id}", Some(RolesManage)),
    r("GET", "/users", Some(UsersView)),
    r("PATCH", "/users/{id}/quota", Some(UsersManage)),
    r("PATCH", "/users/{id}/role", Some(UsersManage)),
    r("DELETE", "/users/{id}", Some(UsersManage)),
    r("GET", "/tenants", Some(UsageView)),
    r("POST", "/tenants", Some(SettingsManage)),
    r("PATCH", "/tenants/{id}", Some(SettingsManage)),
    r("DELETE", "/tenants/{id}", Some(SettingsManage)),
    r("PUT", "/tenants/{id}/users/{userId}", Some(UsersManage)),
    r("PUT", "/tenants/{id}/accounts/{accountId}", Some(AccountsManage)),
    // instance settings and legal documents: distinct from `/settings`
    r("GET", "/settings/instance", Some(UsageView)),
    r("PATCH", "/settings/instance", Some(SettingsManage)),
    r("DELETE", "/settings/instance/{key}", Some(SettingsManage)),
    r("GET", "/settings/legal", Some(UsageView)),
    r("PUT", "/settings/legal/footer", Some(SettingsManage)),
    r("PUT", "/settings/legal/order", Some(SettingsManage)),
    r("PUT", "/settings/legal/documents/{id}", Some(SettingsManage)),
    r("DELETE", "/settings/legal/documents/{id}", Some(SettingsManage)),
    r("POST", "/settings/legal/documents/{id}/reset", Some(SettingsManage)),
    // own preferences: no permission, by design
    r("GET", "/settings", None),
    r("PUT", "/settings", None),
    r("PATCH", "/settings", None),
    // conversations: literals before `{id}`
    r("GET", "/conversations/prompts/all", None),
    r("POST", "/conversations/prompts/all", None),
    r("DELETE", "/conversations/prompts/{promptId}", None),
    r("GET", "/conversations/folders", None),
    r("POST", "/conversations/folders", None),
    r("PATCH", "/conversations/folders/{folderId}", None),
    r("DELETE", "/conversations/folders/{folderId}", None),
    r("GET", "/conversations/search", None),
    r("GET", "/conversations", None),
    r("POST", "/conversations", None),
    r("GET", "/conversations/{id}", None),
    r("PATCH", "/conversations/{id}", None),
    r("DELETE", "/conversations/{id}", None),
    r("POST", "/conversations/{id}/messages", None),
    // the person's own context: no permission, because everyone manages their own
    r("GET", "/personalization/tones", None),
    r("GET", "/personalization", None),
    r("PUT", "/personalization", None),
    r("DELETE", "/personalization", None),
    r("GET", "/memories", None),
    r("POST", "/memories", None),
    r("PATCH", "/memories/{id}", None),
    r("DELETE", "/memories", None),
    r("DELETE", "/memories/{id}", None),
    r("GET", "/knowledge", None),
    r("POST", "/knowledge", None),
    r("PATCH", "/knowledge/{id}", None),
    r("DELETE", "/knowledge/{id}", None),
    r("GET", "/skills", None),
    r("GET", "/skills/{id}", None),
    r("POST", "/skills", None),
    r("PATCH", "/skills/{id}", None),
    r("DELETE", "/skills/{id}", None),
    r("GET", "/quick-answers", None),
    r("POST", "/quick-answers", None),
    r("PATCH", "/quick-answers/{id}", None),
    r("DELETE", "/quick-answers/{id}", None),
    r("GET", "/scheduled-tasks", None),
    r("POST", "/scheduled-tasks", None),
    r("PATCH", "/scheduled-tasks/{id}", None),
    r("DELETE", "/scheduled-tasks/{id}", None),
    // MCP: `check-all` is a literal and must answer as itself
    r("POST", "/mcp/check-all", Some(McpView)),
    r("GET", "/mcp", Some(McpView)),
    r("POST", "/mcp", Some(McpManage)),
    r("PATCH", "/mcp/{id}", Some(McpManage)),
    r("DELETE", "/mcp/{id}", Some(McpManage)),
    r("POST", "/mcp/{id}/probe", Some(McpManage)),
    r("GET", "/cache", Some(UsageView)),
    r("DELETE", "/cache", Some(SettingsManage)),
    r("POST", "/cache/sweep", Some(SettingsManage)),
    r("GET", "/requests/{id}/replayable", Some(UsageView)),
    r("POST", "/requests/{id}/replay", Some(UsageView)),
    r("GET", "/tokens/analytics", Some(UsageView)),
    r("GET", "/tokens/requests", Some(UsageView)),
    r("GET", "/tokens/export", Some(UsageView)),
    r("GET", "/budgets", Some(UsageView)),
    // /notifications: the caller's own bell, so no gate. `None` here means "signed in is
    // enough" - the same reading `/system/capabilities` uses, and the reason a viewer can
    // still see their own request being refused.
    r("GET", "/notifications", None),
    r("POST", "/notifications", None),
    r("DELETE", "/notifications", None),
    r("POST", "/notifications/read", None),
    r("PUT", "/budgets/me", Some(UsageView)),
    // /system: routing, aliases, the instance cap, and the caller's own capabilities
    r("GET", "/system/capabilities", None),
    r("GET", "/system/budget", Some(UsageView)),
    r("PUT", "/system/budget", Some(SettingsManage)),
    r("GET", "/system/routing", Some(UsageView)),
    r("PUT", "/system/routing", Some(SettingsManage)),
    r("GET", "/system/aliases", Some(UsageView)),
    r("PUT", "/system/aliases", Some(SettingsManage)),
    r("GET", "/system/aliases/check", Some(UsageView)),
    r("GET", "/system/aliases/providers", Some(UsageView)),
    r("GET", "/webhooks/events", Some(SettingsManage)),
    r("GET", "/webhooks", Some(SettingsManage)),
    r("POST", "/webhooks", Some(SettingsManage)),
    r("PATCH", "/webhooks/{id}", Some(SettingsManage)),
    r("DELETE", "/webhooks/{id}", Some(SettingsManage)),
    r("POST", "/webhooks/{id}/test", Some(SettingsManage)),
    // Audit: a read and a facet list. No write or delete route exists, by design.
    r("GET", "/audit", Some(SettingsManage)),
    r("GET", "/audit/facets", Some(SettingsManage)),
];

/// A concrete path for a route template, so a test can fire it.
///
/// Every `{param}` becomes `probe`. A param is never a literal in this subtree, so the
/// substitution cannot accidentally collide with a real route.
#[allow(dead_code)]
pub(crate) fn probe_path(template: &str) -> String {
    let mut out = String::with_capacity(template.len());
    let mut in_param = false;
    for ch in template.chars() {
        match ch {
            '{' => in_param = true,
            '}' => {
                in_param = false;
                out.push_str("probe");
            }
            _ if !in_param => out.push(ch),
            _ => {}
        }
    }
    out
}

/// The gate declared for one `(method, path)`, or `None` when it is not served.
#[allow(dead_code)]
pub(crate) fn gate_for(method: &str, path: &str) -> Option<Option<Permission>> {
    ROUTES
        .iter()
        .find(|entry| entry.method == method && entry.path == path)
        .map(|entry| entry.gate)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A literal route is never a param and a param is always a `{…}` segment: the two
    /// spellings decide dispatch, so a typo turns `/mcp/check-all` into a slug.
    #[test]
    fn every_route_is_declared_once_with_a_matching_template() {
        for (index, entry) in ROUTES.iter().enumerate() {
            let key = (entry.method, entry.path);
            assert!(
                !ROUTES
                    .iter()
                    .enumerate()
                    .any(|(other, candidate)| {
                        other != index && (candidate.method, candidate.path) == key
                    }),
                "{} {} is declared twice",
                entry.method,
                entry.path
            );
        }
        assert_eq!(probe_path("/accounts/{id}/test"), "/accounts/probe/test");
        assert_eq!(probe_path("/mcp/check-all"), "/mcp/check-all");
        assert_eq!(probe_path("/settings/legal"), "/settings/legal");
        // The person-shaped prefixes are all param-free except their own ids.
        assert_eq!(probe_path("/quick-answers/{id}"), "/quick-answers/probe");
    }

    /// A gate is a real permission from the catalog, so a route cannot demand a string no
    /// role can be granted.
    #[test]
    fn every_declared_gate_is_in_the_permission_catalog() {
        for entry in ROUTES {
            if let Some(gate) = entry.gate {
                assert!(
                    wp_types::permissions::ALL_PERMISSIONS.contains(&gate),
                    "{} {} demands {}, which no role can hold",
                    entry.method,
                    entry.path,
                    gate.as_str()
                );
            }
        }
    }

    /// The person-shaped surfaces carry **no** gate: a viewer must be able to read and change
    /// their own context, and a permission every account holds would gate nothing.
    #[test]
    fn the_person_shaped_rows_declare_no_permission() {
        for prefix in [
            "/personalization",
            "/memories",
            "/knowledge",
            "/skills",
            "/quick-answers",
            "/scheduled-tasks",
        ] {
            let rows: Vec<&Served> = ROUTES
                .iter()
                .filter(|entry| {
                    entry.path == prefix || entry.path.starts_with(&format!("{prefix}/"))
                })
                .collect();
            assert!(!rows.is_empty(), "{prefix} declares no route");
            for entry in rows {
                assert_eq!(
                    entry.gate, None,
                    "{} {} must not demand a permission",
                    entry.method, entry.path
                );
            }
        }
    }
}
