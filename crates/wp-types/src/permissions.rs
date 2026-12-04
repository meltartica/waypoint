//! The permission catalog.
//!
//! Permissions are a **fixed set defined in code**, because each one maps to a
//! real check on a route; letting an operator invent an arbitrary string would
//! create a badge that grants nothing. Roles are the customizable part: a role is
//! any combination of these keys, so "as customizable as possible" happens at the
//! role layer without ever producing a permission the server cannot enforce.
//!
//! One key is checked in code but deliberately **absent** from this catalog:
//! `providers.manage`. It gates `/config`, and exposing it in the role editor
//! would offer an operator a switch for a route the UI never surfaces.

use serde::{Deserialize, Serialize};

/// The wildcard. A role holding it passes every check.
pub const WILDCARD: &str = "*";

/// A group heading in the role editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionGroupId {
    /// Accounts and credentials.
    Accounts,
    /// Models and pricing.
    Models,
    /// Usage and quota.
    Usage,
    /// MCP servers.
    Mcp,
    /// Users, roles and keys.
    Access,
}

impl PermissionGroupId {
    /// The machine id, which is what the dashboard groups by.
    ///
    /// A separate spelling from the label on purpose: the label is copy and may be
    /// reworded, while this string is what a saved form already holds.
    pub const fn as_str(self) -> &'static str {
        match self {
            PermissionGroupId::Accounts => "accounts",
            PermissionGroupId::Models => "models",
            PermissionGroupId::Usage => "usage",
            PermissionGroupId::Mcp => "mcp",
            PermissionGroupId::Access => "access",
        }
    }
}

/// A group heading plus its label.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PermissionGroup {
    /// Machine id.
    pub id: PermissionGroupId,
    /// Human label.
    pub label: &'static str,
}

/// The five headings, in display order.
pub const PERMISSION_GROUPS: [PermissionGroup; 5] = [
    PermissionGroup { id: PermissionGroupId::Accounts, label: "Accounts & credentials" },
    PermissionGroup { id: PermissionGroupId::Models, label: "Models & pricing" },
    PermissionGroup { id: PermissionGroupId::Usage, label: "Usage & quota" },
    PermissionGroup { id: PermissionGroupId::Mcp, label: "MCP servers" },
    PermissionGroup { id: PermissionGroupId::Access, label: "Users, roles & keys" },
];

/// One permission: the key, its label, and what granting it actually allows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PermissionDef {
    /// The stored string.
    pub key: &'static str,
    /// Badge text.
    pub label: &'static str,
    /// Badge tooltip. Says what turning it on permits, not what it is called.
    pub description: &'static str,
    /// Which heading it sits under.
    pub group: PermissionGroupId,
}

/// The seventeen permissions the server enforces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    /// See the account pool.
    AccountsView,
    /// Add, edit, remove credentials; sync model lists.
    AccountsManage,
    /// See the routable catalog and prices.
    ModelsView,
    /// Enable or disable models gateway-wide.
    ModelsManage,
    /// Refresh the models.dev pricing snapshot.
    PricesSync,
    /// See requests, tokens and costs.
    UsageView,
    /// Break usage down per user.
    UsageViewAll,
    /// See remaining provider allowance.
    QuotaView,
    /// List MCP servers.
    McpView,
    /// Register, edit, delete MCP servers. Can execute local processes.
    McpManage,
    /// Let a model trigger MCP tools. Runs local processes unattended.
    McpInvoke,
    /// See the user list.
    UsersView,
    /// Change a role or delete a user.
    UsersManage,
    /// Create, edit, delete roles.
    RolesManage,
    /// List gateway keys.
    KeysView,
    /// Create, rotate, revoke gateway keys.
    KeysManage,
    /// Change instance settings.
    SettingsManage,
}

impl Permission {
    /// The stored key string. Matches the TS catalog exactly.
    pub const fn as_str(self) -> &'static str {
        match self {
            Permission::AccountsView => "accounts.view",
            Permission::AccountsManage => "accounts.manage",
            Permission::ModelsView => "models.view",
            Permission::ModelsManage => "models.manage",
            Permission::PricesSync => "prices.sync",
            Permission::UsageView => "usage.view",
            Permission::UsageViewAll => "usage.viewAll",
            Permission::QuotaView => "quota.view",
            Permission::McpView => "mcp.view",
            Permission::McpManage => "mcp.manage",
            Permission::McpInvoke => "mcp.invoke",
            Permission::UsersView => "users.view",
            Permission::UsersManage => "users.manage",
            Permission::RolesManage => "roles.manage",
            Permission::KeysView => "keys.view",
            Permission::KeysManage => "keys.manage",
            Permission::SettingsManage => "settings.manage",
        }
    }
}

/// Every permission, for validation and wildcard expansion.
pub const ALL_PERMISSIONS: [Permission; 17] = [
    Permission::AccountsView,
    Permission::AccountsManage,
    Permission::ModelsView,
    Permission::ModelsManage,
    Permission::PricesSync,
    Permission::UsageView,
    Permission::UsageViewAll,
    Permission::QuotaView,
    Permission::McpView,
    Permission::McpManage,
    Permission::McpInvoke,
    Permission::UsersView,
    Permission::UsersManage,
    Permission::RolesManage,
    Permission::KeysView,
    Permission::KeysManage,
    Permission::SettingsManage,
];

/// True when `granted` contains the wildcard or the required key.
///
/// Takes raw strings because that is what a role row stores; an unknown string in
/// the grant list is simply never matched, which is why a write path must reject
/// unknown keys before storing them.
pub fn has_permission(granted: &[String], required: Permission) -> bool {
    granted.iter().any(|g| g == WILDCARD || g == required.as_str())
}

/// True when any of `required` is granted.
pub fn has_any_permission(granted: &[String], required: &[Permission]) -> bool {
    granted.iter().any(|g| g == WILDCARD)
        || required.iter().any(|r| has_permission(granted, *r))
}

/// A seeded starting point, not a fixed tier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoleTemplate {
    /// Also the seeded role's name, lowercased.
    pub id: &'static str,
    /// Display label.
    pub label: &'static str,
    /// What the role is for.
    pub description: &'static str,
    /// Initial grants.
    pub permissions: &'static [&'static str],
}

/// The three roles the server relies on existing. They cannot be deleted.
pub const ROLE_TEMPLATES: [RoleTemplate; 3] = [
    RoleTemplate {
        id: "viewer",
        label: "Viewer",
        description: "Read-only. Can look at everything, can change nothing.",
        permissions: &[
            "accounts.view",
            "models.view",
            "usage.view",
            "quota.view",
            "mcp.view",
            "keys.view",
        ],
    },
    RoleTemplate {
        id: "operator",
        label: "Operator",
        description: "Day-to-day management: accounts, models, pricing and MCP. Cannot touch people or keys.",
        permissions: &[
            "accounts.view",
            "accounts.manage",
            "models.view",
            "models.manage",
            "prices.sync",
            "usage.view",
            "quota.view",
            "mcp.view",
            "mcp.manage",
            "mcp.invoke",
            "keys.view",
        ],
    },
    RoleTemplate {
        id: "admin",
        label: "Admin",
        description: "Full control, including users, roles and gateway keys.",
        permissions: &[WILDCARD],
    },
];

#[cfg(test)]
mod tests {
    use super::*;

    /// The catalog count is load-bearing: `ALL_PERMISSIONS` is what a role write
    /// validates against, and a missing entry silently makes a real check
    /// ungrantable.
    #[test]
    fn the_catalog_is_seventeen_distinct_keys() {
        assert_eq!(ALL_PERMISSIONS.len(), 17);
        let mut keys: Vec<&str> = ALL_PERMISSIONS.iter().map(|p| p.as_str()).collect();
        keys.sort_unstable();
        keys.dedup();
        assert_eq!(keys.len(), 17);
    }

    #[test]
    fn providers_manage_is_not_in_the_catalog() {
        // Checked in code, deliberately not offered in the role editor.
        assert!(!ALL_PERMISSIONS.iter().any(|p| p.as_str() == "providers.manage"));
    }

    #[test]
    fn seeded_templates_only_reference_real_keys() {
        let known: Vec<&str> = ALL_PERMISSIONS.iter().map(|p| p.as_str()).collect();
        for t in ROLE_TEMPLATES {
            for p in t.permissions {
                assert!(*p == WILDCARD || known.contains(p), "{} grants unknown {}", t.id, p);
            }
        }
    }

    #[test]
    fn empty_grants_deny_and_wildcard_allows() {
        assert!(!has_permission(&[], Permission::UsersView));
        assert!(has_permission(&["*".into()], Permission::UsersView));
        assert!(has_any_permission(&["keys.view".into()], &[Permission::UsersView, Permission::KeysView]));
    }
}
