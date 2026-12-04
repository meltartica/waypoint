//! A user's effective permissions, resolved **per request from the database**.
//!
//! Never from a JWT claim. A claim keeps a demoted user privileged until their token
//! expires, and editing a role's permissions has to take effect at once for everyone
//! holding it. The cost is one indexed read per request, which is why it is one
//! statement and not a user read followed by a role read.
//!
//! This is also where an empty grant list has to mean **deny**: a resolver that
//! returned an empty `Vec` and let the caller decide happened once, and the result was
//! that every gateway-key request was denied (the key authenticated, then every
//! `mcp.invoke` check failed) so a security gate looked inert rather than closed.

use sqlx::PgPool;

use crate::error::Result;
use wp_types::{has_permission, Permission, WILDCARD};

/// The resolver statement: role name, grants and tenant in one row.
///
/// The tenant rides along because the request path needs all three and read the user
/// row twice at one point — once for permissions, once inside the budget check. One
/// row, three decisions.
pub const RESOLVE_SQL: &str = "\
SELECT r.name AS role, r.permissions AS permissions, u.tenant_id AS tenant_id \
  FROM users u \
  JOIN roles r ON r.id = u.role_id \
 WHERE u.id = $1";

/// What one user's role grants, plus the tenant scope that came with it.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct RoleGrant {
    /// The role's name, for display only. Authorization reads `permissions`.
    pub role: String,
    /// The role's permission keys, or the wildcard.
    pub permissions: Vec<String>,
    /// Tenant pool for routing, or `None` for an instance-level operator.
    pub tenant_id: Option<String>,
}

impl RoleGrant {
    /// The fail-closed value: no role, no permissions, no tenant.
    ///
    /// Used when the user row is gone — a deleted user whose token has not expired
    /// yet. The TS fell back to the name `viewer` with an empty list; the name is
    /// meaningless once the row is gone, and the empty list is the part that matters.
    #[must_use]
    pub fn denied() -> Self {
        Self { role: String::new(), permissions: Vec::new(), tenant_id: None }
    }

    /// Whether this role grants `permission`, wildcard included.
    #[must_use]
    pub fn may(&self, permission: Permission) -> bool {
        has_permission(&self.permissions, permission)
    }

    /// Whether the grant list holds the wildcard.
    #[must_use]
    pub fn is_wildcard(&self) -> bool {
        self.permissions.iter().any(|p| p == WILDCARD)
    }
}

/// Resolve one user's grants.
///
/// `Ok(None)` means the user row is gone (or the role reference dangles); the caller
/// substitutes [`RoleGrant::denied`]. Returning an error instead would make a deleted
/// user's stale token a 500, and returning an empty grant silently would hide the
/// difference between "no role" and "a role with nothing" from a caller that wants to
/// log it.
pub async fn resolve(pool: &PgPool, user_id: &str) -> Result<Option<RoleGrant>> {
    let row: Option<RoleGrant> = sqlx::query_as(RESOLVE_SQL).bind(user_id).fetch_optional(pool).await?;
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One statement: a user read plus a role read is two round trips per request, and
    /// this runs on every authenticated call.
    #[test]
    fn resolving_permissions_is_one_round_trip() {
        assert_eq!(RESOLVE_SQL.matches("SELECT").count(), 1);
        assert_eq!(RESOLVE_SQL.matches("FROM").count(), 1);
        assert!(!RESOLVE_SQL.contains("UNION"));
        assert!(RESOLVE_SQL.contains("JOIN roles r ON r.id = u.role_id"));
    }

    /// The grants and the tenant come from the same row, so the budget check and the
    /// permission check cannot disagree about who is asking.
    #[test]
    fn the_tenant_rides_along_with_the_grants() {
        assert!(RESOLVE_SQL.contains("u.tenant_id"));
        assert!(RESOLVE_SQL.contains("r.permissions"));
        assert!(RESOLVE_SQL.contains("WHERE u.id = $1"));
    }

    /// The fail-closed value must deny everything, including the wildcard check.
    #[test]
    fn the_fallback_grant_denies_everything() {
        let denied = RoleGrant::denied();
        for permission in wp_types::ALL_PERMISSIONS {
            assert!(!denied.may(permission), "{} leaked through an empty grant", permission.as_str());
        }
        assert!(!denied.is_wildcard());
    }

    /// The wildcard still works, or a new permission key silently locks every admin
    /// out of the feature that shipped it.
    #[test]
    fn a_wildcard_grant_still_covers_a_new_permission() {
        let admin = RoleGrant {
            role: "admin".into(),
            permissions: vec![WILDCARD.into()],
            tenant_id: None,
        };
        assert!(admin.may(Permission::McpInvoke));
        assert!(admin.is_wildcard());
    }
}
