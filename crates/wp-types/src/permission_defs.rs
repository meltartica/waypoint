//! The permission catalog: every key with the label and the sentence that explains it.
//!
//! Ported verbatim from `packages/types/src/permissions.ts`. The copy is part of the
//! contract rather than decoration: the role editor renders these labels and tooltips,
//! so a key with no entry here is a permission an operator cannot be told about, and a
//! sentence that drifts from what the server enforces is worse than no sentence.
//!
//! ## Why this is data and not a method on `Permission`
//!
//! [`Permission::as_str`] must stay a total match that the compiler forces to grow when
//! a variant is added. This table cannot be checked that way — a `[PermissionDef; 17]`
//! literal with a missing entry either fails to compile (wrong length) or silently omits
//! one (right length, wrong rows), so [`catalog_is_complete`] asserts the mapping both
//! ways in a test instead.
//!
//! ## `settings.manage` sits under `access`
//!
//! It governs instance-wide switches, but the sidebar group it renders in is "Users,
//! roles & keys": the group is a placement decision, not a second taxonomy.

use crate::permissions::{PermissionDef, PermissionGroupId};

/// Every permission the server enforces, in the order the role editor shows them.
pub const PERMISSION_DEFS: [PermissionDef; 17] = [
    PermissionDef {
        key: "accounts.view",
        label: "View accounts",
        description: "See the account pool, which providers exist and who configured them.",
        group: PermissionGroupId::Accounts,
    },
    PermissionDef {
        key: "accounts.manage",
        label: "Manage accounts",
        description: "Add, edit and remove provider credentials, and sync their model lists.",
        group: PermissionGroupId::Accounts,
    },
    PermissionDef {
        key: "models.view",
        label: "View models",
        description: "See the routable model catalog, prices and capabilities.",
        group: PermissionGroupId::Models,
    },
    PermissionDef {
        key: "models.manage",
        label: "Manage models",
        description: "Enable or disable models gateway-wide for every user.",
        group: PermissionGroupId::Models,
    },
    PermissionDef {
        key: "prices.sync",
        label: "Sync prices",
        description: "Refresh the models.dev pricing snapshot that every cost calculation reads.",
        group: PermissionGroupId::Models,
    },
    PermissionDef {
        key: "usage.view",
        label: "View usage",
        description: "See request logs, token counts and costs for this instance.",
        group: PermissionGroupId::Usage,
    },
    PermissionDef {
        key: "usage.viewAll",
        label: "View all users' usage",
        description: "Break usage down per user. Without it only your own requests are attributable.",
        group: PermissionGroupId::Usage,
    },
    PermissionDef {
        key: "quota.view",
        label: "View provider quota",
        description: "See how much subscription allowance each provider account has left.",
        group: PermissionGroupId::Usage,
    },
    PermissionDef {
        key: "mcp.view",
        label: "View MCP servers",
        description: "List the registered MCP servers and their public slugs.",
        group: PermissionGroupId::Mcp,
    },
    PermissionDef {
        key: "mcp.manage",
        label: "Manage MCP servers",
        description: "Register, edit and delete MCP servers. This can execute local processes with \
                      the API's privileges.",
        group: PermissionGroupId::Mcp,
    },
    PermissionDef {
        key: "mcp.invoke",
        label: "Let models call MCP tools",
        description: "Allow a model to trigger registered MCP tools during a chat request. \
                      Separate from managing servers: this runs local processes unattended, \
                      chosen by the model rather than by a person.",
        group: PermissionGroupId::Mcp,
    },
    PermissionDef {
        key: "users.view",
        label: "View users",
        description: "See the user list and which role each one holds.",
        group: PermissionGroupId::Access,
    },
    PermissionDef {
        key: "users.manage",
        label: "Manage users",
        description: "Change a user's role, or delete a user.",
        group: PermissionGroupId::Access,
    },
    PermissionDef {
        key: "roles.manage",
        label: "Manage roles",
        description: "Create, edit and delete roles, including which permissions each grants.",
        group: PermissionGroupId::Access,
    },
    PermissionDef {
        key: "keys.view",
        label: "View gateway keys",
        description: "List the API keys clients use to reach the gateway.",
        group: PermissionGroupId::Access,
    },
    PermissionDef {
        key: "keys.manage",
        label: "Manage gateway keys",
        description: "Create, rotate and revoke gateway keys. This grants access, so it is \
                      deliberate.",
        group: PermissionGroupId::Access,
    },
    PermissionDef {
        key: "settings.manage",
        label: "Manage settings",
        description: "Change instance-wide gateway settings.",
        group: PermissionGroupId::Access,
    },
];

/// The definition for one key, or `None` when the key is not in the catalog.
pub fn definition(key: &str) -> Option<&'static PermissionDef> {
    PERMISSION_DEFS.iter().find(|def| def.key == key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::{ALL_PERMISSIONS, WILDCARD};

    /// Both directions: every enforced permission has a definition, and every
    /// definition names a permission that is actually enforced. One direction alone
    /// would let the two lists drift while both kept their lengths.
    #[test]
    fn catalog_is_complete() {
        for permission in ALL_PERMISSIONS {
            assert!(
                definition(permission.as_str()).is_some(),
                "{} is enforced but has no definition",
                permission.as_str()
            );
        }
        for def in PERMISSION_DEFS {
            assert!(
                ALL_PERMISSIONS.iter().any(|p| p.as_str() == def.key),
                "{} has a definition but is never enforced",
                def.key
            );
        }
    }

    /// The wildcard is a grant, not a permission: it must not appear as a row an
    /// operator ticks, or the editor would offer "everything" beside the real keys.
    #[test]
    fn the_wildcard_is_not_a_row() {
        assert_eq!(definition(WILDCARD), None);
    }

    /// Copy is part of the contract: a blank label or description renders an empty
    /// badge, which reads as a permission with no consequences.
    #[test]
    fn every_row_has_copy() {
        for def in PERMISSION_DEFS {
            assert!(!def.label.trim().is_empty(), "{} has no label", def.key);
            assert!(!def.description.trim().is_empty(), "{} has no description", def.key);
            assert!(!def.group.as_str().is_empty(), "{} has no group", def.key);
        }
    }

    /// A typo'd key must answer `None` rather than the nearest match.
    #[test]
    fn an_unknown_key_is_not_a_guess() {
        assert!(definition("accounts.veiw").is_none());
        assert!(definition("").is_none());
        assert_eq!(definition("accounts.view").map(|d| d.label), Some("View accounts"));
    }

    /// `Permission::as_str` and the catalog must agree exactly, including case: the
    /// stored grant strings are what every check compares against.
    #[test]
    fn keys_match_the_enforced_spelling() {
        let spelled: Vec<&str> = PERMISSION_DEFS.iter().map(|d| d.key).collect();
        for permission in ALL_PERMISSIONS {
            let key = permission.as_str();
            assert!(spelled.contains(&key), "{key} is spelled differently in the catalog");
        }
    }
}
