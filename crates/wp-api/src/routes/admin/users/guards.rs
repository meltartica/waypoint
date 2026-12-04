//! The five refusals, as pure functions over capabilities.
//!
//! Split from the handlers because these are the feature: a guard that needs a database to
//! answer cannot be tested offline, and a test is the only thing that keeps a refusal in
//! place once someone finds it inconvenient.
//!
//! **Capability, never a role name.** A role called `admin` that holds nothing administers
//! nothing, and a custom role holding the wildcard is an administrator. Every guard here
//! therefore takes permissions (`&[String]`) or a count, and never a `name`.

use serde_json::Value;
use wp_types::permissions::{Permission, WILDCARD};

use crate::error::ApiError;
use crate::routes::admin::respond::invalid;

/// A refusal a guard decided.
pub(crate) struct Refusal {
    /// Always 409 for these five: the request was understood and the state forbids it.
    pub status: u16,
    /// The stable code a client branches on.
    pub code: &'static str,
    /// A sentence that says what to do instead.
    pub message: &'static str,
}

impl Refusal {
    /// The refusal as the dashboard's error envelope.
    pub(crate) fn into_error(self) -> ApiError {
        ApiError::new(self.status, self.code, self.message)
    }
}

/// Can this role administer access at all: users, roles, or everything?
pub(crate) fn can_administer(permissions: &[String]) -> bool {
    permissions.iter().any(|grant| {
        grant == WILDCARD
            || grant == Permission::UsersManage.as_str()
            || grant == Permission::RolesManage.as_str()
    })
}

/// Can this role create, edit and delete roles?
pub(crate) fn can_manage_roles(permissions: &[String]) -> bool {
    permissions
        .iter()
        .any(|grant| grant == WILDCARD || grant == Permission::RolesManage.as_str())
}

/// Deleting a user.
pub(crate) fn guard_delete_user(
    actor_id: &str,
    target_id: &str,
    target_can_administer: bool,
    others_who_can_administer: i64,
) -> Option<Refusal> {
    if actor_id == target_id {
        return Some(Refusal {
            status: 409,
            code: "SELF_DELETE",
            message: "You cannot delete your own account.",
        });
    }
    (target_can_administer && others_who_can_administer == 0).then_some(Refusal {
        status: 409,
        code: "LAST_ADMIN",
        message: "This is the last user who can manage access. Promote someone else first.",
    })
}

/// Deleting a role: seeded first, then held.
pub(crate) fn guard_delete_role(system: bool, holders: i64) -> Option<Refusal> {
    if system {
        return Some(Refusal {
            status: 409,
            code: "SYSTEM_ROLE",
            message: "That role is built in and cannot be deleted. Edit its permissions instead.",
        });
    }
    (holders > 0).then_some(Refusal {
        status: 409,
        code: "ROLE_IN_USE",
        message: "Users still hold this role. Reassign them first.",
    })
}

/// Editing a role's permissions: the wildcard must survive on **some** role that can manage
/// roles, checked across every other role.
pub(crate) fn guard_edit_role(
    keeps_role_manage: bool,
    other_roles_can_manage: i64,
) -> Option<Refusal> {
    (!keeps_role_manage && other_roles_can_manage == 0).then_some(Refusal {
        status: 409,
        code: "LAST_ROLE_ADMIN",
        message: "This is the only role that can manage roles. Grant that permission to another \
                  role first, or access control becomes unreachable.",
    })
}

/// Assigning a role: the same rule from the other side.
pub(crate) fn guard_assign_role(
    role_can_administer: bool,
    others_who_can_administer: i64,
) -> Option<Refusal> {
    (!role_can_administer && others_who_can_administer == 0).then_some(Refusal {
        status: 409,
        code: "LAST_ADMIN",
        message: "That role cannot manage users or roles, and nobody else can either.",
    })
}

/// Validate a permission list, refusing an unknown key: a badge that grants nothing is worse
/// than a rejected write.
pub(crate) fn checked_permissions(raw: &Value) -> Result<Vec<String>, ApiError> {
    let rows = raw
        .as_array()
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send `permissions`: an array."))?;
    let known: Vec<&str> = wp_types::permissions::ALL_PERMISSIONS
        .iter()
        .map(|permission| permission.as_str())
        .collect();
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let grant = row
            .as_str()
            .ok_or_else(|| invalid("VALIDATION_ERROR", "every permission must be a string."))?;
        if grant != WILDCARD && !known.contains(&grant) {
            return Err(invalid(
                "VALIDATION_ERROR",
                format!("\"{grant}\" is not a permission this gateway enforces."),
            ));
        }
        out.push(grant.to_owned());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn code(refusal: Option<Refusal>) -> &'static str {
        refusal.expect("the guard must refuse").code
    }

    /// **Invariant 13.** Each of the five ways to lock a deployment out of access control is a
    /// 409 with **its own** code, so a client can tell the operator which one it hit. They are
    /// computed from capabilities, never from role names.
    #[test]
    fn the_five_guards_each_refuse_with_their_own_code() {
        // 1. deleting yourself
        assert_eq!(code(guard_delete_user("u1", "u1", true, 3)), "SELF_DELETE");
        // 2. deleting the last access administrator
        assert_eq!(code(guard_delete_user("u1", "u2", true, 0)), "LAST_ADMIN");
        // 3. deleting a seeded role
        assert_eq!(code(guard_delete_role(true, 0)), "SYSTEM_ROLE");
        // 4. deleting a held role
        assert_eq!(code(guard_delete_role(false, 2)), "ROLE_IN_USE");
        // 5. removing the only role that can administer roles
        assert_eq!(code(guard_edit_role(false, 0)), "LAST_ROLE_ADMIN");
        // and the assignment side of the same rule
        assert_eq!(code(guard_assign_role(false, 0)), "LAST_ADMIN");

        for refusal in [
            guard_delete_user("u1", "u1", true, 9),
            guard_delete_role(true, 0),
            guard_edit_role(false, 0),
        ] {
            let refusal = refusal.expect("refused");
            assert_eq!(refusal.status, 409, "{}", refusal.code);
            let error = Refusal {
                status: refusal.status,
                code: refusal.code,
                message: refusal.message,
            }
            .into_error();
            assert_eq!(error.code(), refusal.code);
            assert!(!refusal.message.is_empty());
        }

        // The allowed paths are silent, which is what makes the refusals meaningful.
        assert!(guard_delete_user("u1", "u2", true, 1).is_none());
        assert!(guard_delete_user("u1", "u2", false, 0).is_none());
        assert!(guard_delete_role(false, 0).is_none());
        assert!(guard_edit_role(true, 0).is_none());
        assert!(guard_edit_role(false, 1).is_none());
        assert!(guard_assign_role(true, 0).is_none());
    }

    /// Capability, not the name: a role called "admin" that cannot manage anything is not an
    /// administrator, and a custom role holding the wildcard is.
    #[test]
    fn the_guards_read_capability_and_never_a_role_name() {
        assert!(can_administer(&[WILDCARD.to_owned()]));
        assert!(can_administer(&["users.manage".to_owned()]));
        assert!(can_administer(&["roles.manage".to_owned()]));
        assert!(!can_administer(&["accounts.view".to_owned()]));
        assert!(!can_manage_roles(&["users.manage".to_owned()]), "users is not roles");
        assert!(can_manage_roles(&[WILDCARD.to_owned()]));
    }

    /// A permission write rejects an unknown key: a badge that grants nothing is worse than a
    /// rejected form, because it looks like it works.
    #[test]
    fn an_unknown_permission_is_refused() {
        assert!(checked_permissions(&json!(["accounts.view", "*"])).is_ok());
        assert!(checked_permissions(&json!(["accounts.view", "accounts.destroy"])).is_err());
        assert!(checked_permissions(&json!([1])).is_err());
        assert!(checked_permissions(&json!("nope")).is_err());
    }
}
