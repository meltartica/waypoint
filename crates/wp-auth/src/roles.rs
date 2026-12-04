//! The guards that keep access control reachable.
//!
//! Ported from the role and user handlers in `apps/api/src/routes/users-admin.ts`, and
//! from `AGENTS.md` §7: "Guards that keep access control reachable: deleting a seeded
//! role → 409 `SYSTEM_ROLE`; deleting a role still held → 409 `ROLE_IN_USE`; removing
//! the wildcard from the only role that can administer roles → 409 `LAST_ROLE_ADMIN`
//! (checked across **every** other role); demoting the last administrator → 409
//! `LAST_ADMIN`; deleting yourself → 409 `SELF_DELETE`. Once the first admin role is
//! edited there is **no bootstrap path** from the UI."
//!
//! ## Why these checks live here, as functions over rows
//!
//! Each one is the difference between "an operator can undo a mistake" and "the
//! instance has no way back", and each is one condition away from being a check
//! nobody can reach. Written as functions over the rows they need, they are testable
//! without a database — including the part that matters most, that the "is anybody
//! else able to?" scan looks at **every** other role rather than at the page that
//! happened to be loaded.
//!
//! ## One gap in the TypeScript, closed here
//!
//! `PATCH /roles/:id` only ran the last-role-admin check when the **wildcard** was
//! removed. A role with an explicit `roles.manage` grant could lose it with no check
//! at all, and if it was the only role that could administer roles the instance was
//! equally stuck. [`guard_role_edit`] fires whenever a role **stops** being able to
//! administer roles, which covers both spellings.

use wp_types::{ALL_PERMISSIONS, WILDCARD};

/// The facts about one role that a guard decides with.
///
/// A borrowed view rather than the row itself: the guards need no timestamps, and a
/// test should not have to build a `NaiveDateTime` to prove an authorisation rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoleFacts<'a> {
    /// Row id.
    pub id: &'a str,
    /// Stable lowercase identifier. Never read by an authorisation decision: the
    /// permissions are what count.
    pub name: &'a str,
    /// Permission keys, possibly `["*"]`.
    pub permissions: &'a [String],
    /// True for the three seeded roles: editable, not deletable.
    pub system: bool,
}

impl<'a> From<&'a wp_db::models::role::RoleRow> for RoleFacts<'a> {
    fn from(row: &'a wp_db::models::role::RoleRow) -> Self {
        Self {
            id: &row.id,
            name: &row.name,
            permissions: &row.permissions,
            system: row.system,
        }
    }
}

/// A guard that refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardFailure {
    /// A seeded role cannot be deleted, only edited.
    SystemRole,
    /// `n` users still hold the role.
    RoleInUse {
        /// How many.
        holders: usize,
    },
    /// This is the only role that can administer roles.
    LastRoleAdmin,
    /// This would leave nobody able to administer access.
    LastAdmin,
    /// You cannot delete your own account.
    SelfDelete,
    /// A role name that is already taken.
    NameTaken {
        /// The name that clashed.
        name: String,
    },
    /// Keys that are not in the catalog.
    UnknownPermission {
        /// The rejected keys.
        keys: Vec<String>,
    },
    /// A role name that does not fit the naming rule.
    InvalidName,
}

impl GuardFailure {
    /// The stable machine code a client branches on.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::SystemRole => "SYSTEM_ROLE",
            Self::RoleInUse { .. } => "ROLE_IN_USE",
            Self::LastRoleAdmin => "LAST_ROLE_ADMIN",
            Self::LastAdmin => "LAST_ADMIN",
            Self::SelfDelete => "SELF_DELETE",
            Self::NameTaken { .. } => "NAME_TAKEN",
            Self::UnknownPermission { .. } => "UNKNOWN_PERMISSION",
            Self::InvalidName => "VALIDATION_ERROR",
        }
    }

    /// The status. Every access-control guard answers **409**: the request was valid,
    /// and the state it would produce is what is refused.
    #[must_use]
    pub const fn status(&self) -> u16 {
        match self {
            Self::UnknownPermission { .. } | Self::InvalidName => 400,
            _ => 409,
        }
    }

    /// The sentence the dashboard shows.
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::SystemRole => {
                "This is a built-in role and cannot be deleted. Edit its permissions instead.".into()
            }
            Self::RoleInUse { holders } => format!(
                "{holders} user{} still hold this role. Reassign them first.",
                if *holders == 1 { "" } else { "s" }
            ),
            Self::LastRoleAdmin => "This is the only role that can manage roles. Grant that permission to another role first, or you will lose the ability to change access.".into(),
            Self::LastAdmin => "This is the last way into access control. Promote someone else first.".into(),
            Self::SelfDelete => "You cannot delete your own account.".into(),
            Self::NameTaken { name } => format!("A role named \"{name}\" already exists."),
            Self::UnknownPermission { keys } => format!("Not a permission: {}", keys.join(", ")),
            Self::InvalidName => {
                "Use lowercase letters, digits, dots, dashes or underscores".into()
            }
        }
    }
}

/// Whether these grants can administer users or roles.
///
/// Capability, never a role name: an operator may rename or re-grant freely, and a
/// check on the string "admin" would be wrong the first time somebody created a
/// second administrator role.
#[must_use]
pub fn can_administer(permissions: &[String]) -> bool {
    let has = |key: &str| permissions.iter().any(|grant| grant == WILDCARD || grant == key);
    has("users.manage") || has("roles.manage")
}

/// Whether these grants can administer **roles** specifically.
#[must_use]
pub fn can_manage_roles(permissions: &[String]) -> bool {
    permissions
        .iter()
        .any(|grant| grant == WILDCARD || grant == "roles.manage")
}

/// Validate, dedupe and order a submitted permission list.
///
/// Unknown keys are **rejected**, not dropped: a role whose badge grants nothing is
/// worse than a 400, because it looks like it should work and the check written
/// against the real key silently denies. The accepted list comes back in catalog
/// order with the wildcard last, so the role editor renders the same thing twice.
pub fn sanitise_permissions(input: &[String]) -> Result<Vec<String>, GuardFailure> {
    let mut bad: Vec<String> = input
        .iter()
        .filter(|key| key.as_str() != WILDCARD && !ALL_PERMISSIONS.iter().any(|p| p.as_str() == key.as_str()))
        .cloned()
        .collect();
    if !bad.is_empty() {
        bad.sort_unstable();
        bad.dedup();
        return Err(GuardFailure::UnknownPermission { keys: bad });
    }
    let mut ordered: Vec<String> = ALL_PERMISSIONS
        .iter()
        .filter(|permission| input.iter().any(|key| key == permission.as_str()))
        .map(|permission| permission.as_str().to_owned())
        .collect();
    if input.iter().any(|key| key == WILDCARD) {
        ordered.push(WILDCARD.to_owned());
    }
    Ok(ordered)
}

/// A role name: lowercase, and a leading letter or digit.
#[must_use]
pub fn valid_role_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    name.len() <= 48
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// Deleting a role: never a seeded one, never one still held.
pub fn guard_delete_role(role: &RoleFacts<'_>, holders: usize) -> Result<(), GuardFailure> {
    if role.system {
        return Err(GuardFailure::SystemRole);
    }
    if holders > 0 {
        return Err(GuardFailure::RoleInUse { holders });
    }
    Ok(())
}

/// Editing a role's permissions.
///
/// Fires when the role **stops** being able to administer roles and no other role
/// can — which is the case that leaves the instance with no UI path back to access
/// control. `others` must be every other role, not a page of them.
pub fn guard_role_edit(
    target: &RoleFacts<'_>,
    next: &[String],
    others: &[RoleFacts<'_>],
) -> Result<(), GuardFailure> {
    if !can_manage_roles(target.permissions) || can_manage_roles(next) {
        return Ok(());
    }
    if others.iter().any(|role| can_manage_roles(role.permissions)) {
        return Ok(());
    }
    Err(GuardFailure::LastRoleAdmin)
}

/// Moving a user to another role.
///
/// `other_users_grants` is every **other** user's role permissions: if the new role
/// cannot administer and nobody else can either, access control becomes unreachable.
pub fn guard_user_role_change(
    next_role: &RoleFacts<'_>,
    other_users_grants: &[&[String]],
) -> Result<(), GuardFailure> {
    if can_administer(next_role.permissions) {
        return Ok(());
    }
    if other_users_grants.iter().any(|grants| can_administer(grants)) {
        return Ok(());
    }
    Err(GuardFailure::LastAdmin)
}

/// Deleting a user: never yourself, and never the last way into access control.
pub fn guard_delete_user(
    actor_id: &str,
    target_id: &str,
    target_grants: &[String],
    other_users_grants: &[&[String]],
) -> Result<(), GuardFailure> {
    if actor_id == target_id {
        return Err(GuardFailure::SelfDelete);
    }
    if can_administer(target_grants)
        && !other_users_grants.iter().any(|grants| can_administer(grants))
    {
        return Err(GuardFailure::LastAdmin);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
