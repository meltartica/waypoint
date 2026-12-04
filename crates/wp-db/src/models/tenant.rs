//! `tenants`: a named pool of provider accounts, and the people who route through
//! them.
//!
//! ## A tenant is not a security boundary
//!
//! Two tenants share `requests`, `audit_logs` and the instance settings, and
//! permissions still come from the role. A tenant narrows **which accounts** a
//! request may be routed to; it does not narrow what anyone can see. Nothing in this
//! crate may be built on the assumption that it does.
//!
//! ## Why both foreign keys are nullable
//!
//! `Account.tenant_id = null` is the **shared pool** and the default, so an existing
//! install is unaffected: every account it has stays shared and every caller keeps
//! seeing all of them. `User.tenant_id = null` is an **instance-level operator** who
//! sees every account. Putting the old behaviour on "no tenant" makes the feature
//! opt-in per person rather than a switch that has to be flipped.
//!
//! Membership lives on the **user**, so re-assigning someone moves every credential
//! they can reach at once. Deleting a tenant moves its members and its accounts to
//! shared (`ON DELETE SET NULL`) and reports how many of each.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `tenants`.
#[derive(Debug, Clone, FromRow)]
pub struct TenantRow {
    /// Row id.
    pub id: String,
    /// Display name. Not unique: two customers may share a trading name.
    pub name: String,
    /// URL-safe and unique, so a tenant can be named in a URL and in a config file.
    pub slug: String,
    /// Whether the tenant may be used. A disabled tenant keeps its rows.
    pub active: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl TenantRow {
    /// Whether `slug` is safe to put in a path segment.
    ///
    /// Lowercase ASCII, digits, `-` and `_`. Checked on write rather than escaped on
    /// read: a slug that needs escaping is a slug that will be pasted into a config
    /// file and a shell, and one canonical spelling is worth more than accepting
    /// everything.
    #[must_use]
    pub fn slug_is_url_safe(slug: &str) -> bool {
        !slug.is_empty()
            && slug
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    }

    /// Whether this tenant may be routed through right now.
    #[must_use]
    pub const fn is_usable(&self) -> bool {
        self.active
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The slug is the identifier that appears in a URL and a config file, so it has
    /// one accepted spelling.
    #[test]
    fn a_slug_is_lowercase_url_safe_ascii() {
        assert!(TenantRow::slug_is_url_safe("acme"));
        assert!(TenantRow::slug_is_url_safe("acme-2_internal"));
        assert!(!TenantRow::slug_is_url_safe("Acme"));
        assert!(!TenantRow::slug_is_url_safe("acme corp"));
        assert!(!TenantRow::slug_is_url_safe(""));
    }

    /// A disabled tenant is kept but not routable: disabling must not delete the
    /// accounts it names.
    #[test]
    fn a_disabled_tenant_is_not_usable() {
        let mut tenant = TenantRow {
            id: "t1".into(),
            name: "Acme".into(),
            slug: "acme".into(),
            active: true,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        };
        assert!(tenant.is_usable());
        tenant.active = false;
        assert!(!tenant.is_usable());
    }
}
