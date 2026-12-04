//! The guards that keep access control reachable.

use super::*;

fn perms(keys: &[&str]) -> Vec<String> {
    keys.iter().map(|key| (*key).to_owned()).collect()
}

fn role<'a>(id: &'a str, keys: &'a [String], system: bool) -> RoleFacts<'a> {
    RoleFacts { id, name: id, permissions: keys, system }
}

/// The invariant: removing the wildcard from the only role that can administer
/// roles is refused, and the scan is across **every** other role — a role granted
/// `roles.manage` at the end of a long list still counts.
#[test]
fn removing_the_last_role_admin_is_refused_checked_across_every_other_role() {
    let wildcard = perms(&[WILDCARD]);
    let admin = role("admin", &wildcard, true);

    // Twenty roles, none of which can administer roles: refused.
    let narrow: Vec<Vec<String>> = (0..20)
        .map(|i| perms(&[if i % 2 == 0 { "accounts.view" } else { "mcp.invoke" }]))
        .collect();
    let mut others: Vec<RoleFacts<'_>> = narrow
        .iter()
        .map(|keys| RoleFacts { id: "r", name: "r", permissions: keys, system: false })
        .collect();
    assert_eq!(
        guard_role_edit(&admin, &perms(&["accounts.view"]), &others),
        Err(GuardFailure::LastRoleAdmin)
    );
    assert_eq!(GuardFailure::LastRoleAdmin.status(), 409);
    assert_eq!(GuardFailure::LastRoleAdmin.code(), "LAST_ROLE_ADMIN");

    // The very last role in that list can manage roles: allowed, which is only
    // true if the whole list was consulted.
    let granting = perms(&["roles.manage"]);
    others.push(RoleFacts { id: "last", name: "last", permissions: &granting, system: false });
    assert_eq!(guard_role_edit(&admin, &perms(&["accounts.view"]), &others), Ok(()));

    // Keeping the wildcard, or keeping roles.manage, is always fine.
    assert_eq!(guard_role_edit(&admin, &wildcard, &others[..20]), Ok(()));
    let explicit = perms(&["roles.manage"]);
    let explicit_role = role("ops", &explicit, false);
    assert_eq!(guard_role_edit(&explicit_role, &perms(&[]), &others[..20]), Err(GuardFailure::LastRoleAdmin));
    // The TypeScript only ran the check when the wildcard went; losing an explicit
    // roles.manage grant is the same loss of access control.
    assert_eq!(
        guard_role_edit(&explicit_role, &perms(&["users.view"]), &others[..20]),
        Err(GuardFailure::LastRoleAdmin)
    );
    // A role that could never administer roles is never the last one.
    let viewer_grants = perms(&["accounts.view"]);
    let viewer = role("viewer", &viewer_grants, true);
    assert_eq!(guard_role_edit(&viewer, &perms(&[]), &others[..20]), Ok(()));
}

/// A seeded role cannot be deleted; a held role cannot vanish under its holders.
#[test]
fn a_system_role_and_a_held_role_cannot_be_deleted() {
    let wildcard = perms(&[WILDCARD]);
    let seeded = role("admin", &wildcard, true);
    assert_eq!(guard_delete_role(&seeded, 0), Err(GuardFailure::SystemRole));
    assert_eq!(GuardFailure::SystemRole.code(), "SYSTEM_ROLE");

    let auditor_grants = perms(&["usage.view"]);
    let custom = role("auditor", &auditor_grants, false);
    assert_eq!(
        guard_delete_role(&custom, 2),
        Err(GuardFailure::RoleInUse { holders: 2 })
    );
    assert_eq!(
        GuardFailure::RoleInUse { holders: 2 }.message(),
        "2 users still hold this role. Reassign them first."
    );
    assert_eq!(guard_delete_role(&custom, 0), Ok(()));
}

/// Demoting the last administrator, and deleting yourself, are the two ways to
/// lock the instance with one click.
#[test]
fn the_last_admin_and_your_own_account_are_protected() {
    let viewer = perms(&["accounts.view"]);
    let viewer_role = role("viewer", &viewer, true);
    let admin = perms(&["users.manage"]);
    let nobody: Vec<&[String]> = vec![&viewer, &viewer];
    assert_eq!(
        guard_user_role_change(&viewer_role, &nobody),
        Err(GuardFailure::LastAdmin)
    );
    let somebody: Vec<&[String]> = vec![&viewer, &admin];
    assert_eq!(guard_user_role_change(&viewer_role, &somebody), Ok(()));
    // Moving to a role that can administer is always allowed.
    let admin_role = role("admin", &admin, true);
    assert_eq!(guard_user_role_change(&admin_role, &[]), Ok(()));

    assert_eq!(
        guard_delete_user("u1", "u1", &admin, &[&admin]),
        Err(GuardFailure::SelfDelete)
    );
    assert_eq!(guard_delete_user("u1", "u2", &admin, &[&viewer]), Err(GuardFailure::LastAdmin));
    assert_eq!(guard_delete_user("u1", "u2", &admin, &[&admin]), Ok(()));
    // A non-admin target is never the last admin.
    assert_eq!(guard_delete_user("u1", "u2", &viewer, &[&viewer]), Ok(()));
    assert_eq!(GuardFailure::SelfDelete.message(), "You cannot delete your own account.");
}

/// A permission list is validated, deduped and put in catalog order with the
/// wildcard last, because the editor renders it back.
#[test]
fn a_role_write_rejects_unknown_keys_and_orders_real_ones() {
    assert_eq!(
        sanitise_permissions(&perms(&["accounts.view", "not.a.permission"])),
        Err(GuardFailure::UnknownPermission { keys: vec!["not.a.permission".into()] })
    );
    let ordered = sanitise_permissions(&perms(&[
        WILDCARD,
        "usage.view",
        "accounts.view",
        "usage.view",
    ]))
    .expect("valid");
    assert_eq!(ordered, perms(&["accounts.view", "usage.view", WILDCARD]));
    assert!(sanitise_permissions(&[]).expect("valid").is_empty());
    assert!(valid_role_name("ops.on-call_2"));
    assert!(!valid_role_name("Ops"));
    assert!(!valid_role_name("-ops"));
    assert!(!valid_role_name(""));
    assert_eq!(GuardFailure::InvalidName.status(), 400);
}
