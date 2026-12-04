//! `roles`: a named set of permission keys.
//!
//! Permissions are a **fixed catalog in code** (`wp_types::ALL_PERMISSIONS`) and
//! roles are the customizable layer, so nothing an operator types can create a
//! grant the server cannot enforce. `permissions` is a Postgres `TEXT[]` and holds
//! either catalog keys or the wildcard `*`, and the wildcard means "everything,
//! including permissions added later" — without it every deployment's admin
//! silently loses each new feature until the role is edited by hand.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use wp_types::{has_permission, Permission, WILDCARD};

/// One row of `roles`.
#[derive(Debug, Clone, FromRow)]
pub struct RoleRow {
    /// Row id.
    pub id: String,
    /// Stable lowercase identifier, unique. Authorization never reads this:
    /// permissions are read, role **names** are not.
    pub name: String,
    /// Display label.
    pub label: String,
    /// What the role is for.
    pub description: Option<String>,
    /// Permission keys, or `["*"]`.
    pub permissions: Vec<String>,
    /// True for the three seeded roles: editable, not deletable.
    pub system: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl RoleRow {
    /// Whether this role grants `permission`, wildcard included.
    ///
    /// Delegates to the catalog so the wildcard has one definition. A local
    /// `contains` would drop the wildcard and deny every administrator the moment
    /// a new permission key shipped.
    #[must_use]
    pub fn grants(&self, permission: Permission) -> bool {
        has_permission(&self.permissions, permission)
    }

    /// True when this role holds the wildcard.
    #[must_use]
    pub fn is_wildcard(&self) -> bool {
        self.permissions.iter().any(|p| p == WILDCARD)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn role(permissions: &[&str]) -> RoleRow {
        RoleRow {
            id: "r1".into(),
            name: "operator".into(),
            label: "Operator".into(),
            description: None,
            permissions: permissions.iter().map(|p| (*p).to_owned()).collect(),
            system: true,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// The wildcard must grant a key that did not exist when the role was written.
    #[test]
    fn the_wildcard_grants_a_permission_added_later() {
        let admin = role(&[WILDCARD]);
        assert!(admin.is_wildcard());
        assert!(admin.grants(Permission::RolesManage));
        assert!(admin.grants(Permission::PricesSync));
    }

    /// An explicit list grants only itself.
    #[test]
    fn an_explicit_grant_does_not_widen() {
        let operator = role(&["accounts.view"]);
        assert!(operator.grants(Permission::AccountsView));
        assert!(!operator.grants(Permission::AccountsManage));
        assert!(!operator.is_wildcard());
    }
}
