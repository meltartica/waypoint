//! Who may have an account, and which role they get.

use super::*;

/// The three seeded role names, as `&'static str` so a set of `RoleFacts` can borrow
/// them without owning anything.
const ROLE_NAMES: [&str; 3] = ["viewer", "operator", "admin"];

fn facts(grants: &[Vec<String>]) -> Vec<RoleFacts<'_>> {
    ROLE_NAMES
        .iter()
        .enumerate()
        .map(|(index, name)| RoleFacts {
            id: name,
            name,
            permissions: &grants[index],
            system: true,
        })
        .collect()
}

fn grants() -> Vec<Vec<String>> {
    vec![vec![], vec![], vec!["*".into()]]
}

fn identity(email: &str, groups: &[&str]) -> Identity {
    Identity {
        subject: "sub".into(),
        email: email.into(),
        name: None,
        groups: groups.iter().map(|g| (*g).to_owned()).collect(),
    }
}

/// The domain and group gates run before any role mapping, so an identity that may
/// not sign in cannot learn what it would have been given.
#[test]
fn the_allowed_domain_and_group_lists_gate_the_login() {
    let mut config = crate::oidc::test_support::config();
    let granted = grants();
    let facts = facts(&granted);
    config.allowed_domains = vec!["example.com".into()];
    let policy = AccountPolicy { config: &config, roles: &facts };
    assert_eq!(policy.resolve_role(&identity("a@example.com", &[])), Ok("viewer".into()));
    assert_eq!(
        policy.resolve_role(&identity("a@evil.test", &[])),
        Err(OidcError::Forbidden("This email domain is not allowed to sign in to this gateway."))
    );

    let mut config = crate::oidc::test_support::config();
    config.allowed_groups = vec!["staff".into()];
    let policy = AccountPolicy { config: &config, roles: &facts };
    assert_eq!(policy.resolve_role(&identity("a@b.co", &["staff"])), Ok("viewer".into()));
    assert!(matches!(
        policy.resolve_role(&identity("a@b.co", &["visitors"])),
        Err(OidcError::Forbidden(_))
    ));
}

/// The mapping is used only when the role it names exists; a miss falls back to the
/// default, and a missing default is a misconfiguration rather than a silent `viewer`.
#[test]
fn a_role_mapping_is_used_only_when_the_role_exists() {
    let granted = grants();
    let facts = facts(&granted);
    let mut config = crate::oidc::test_support::config();
    config.role_map.insert("admins".into(), "admin".into());
    config.role_map.insert("ghosts".into(), "no-such-role".into());
    let policy = AccountPolicy { config: &config, roles: &facts };
    assert_eq!(policy.resolve_role(&identity("a@b.co", &["admins"])), Ok("admin".into()));
    // A mapping to a missing role falls through to the default, not to an error.
    assert_eq!(
        policy.resolve_role(&identity("a@b.co", &["ghosts"])),
        Ok("viewer".into())
    );
    assert_eq!(
        policy.resolve_role(&identity("a@b.co", &[])),
        Ok(config.default_role.clone())
    );

    let mut broken = config.clone();
    broken.default_role = "no-such-role".into();
    let policy = AccountPolicy { config: &broken, roles: &facts };
    assert_eq!(policy.resolve_role(&identity("a@b.co", &["ghosts"])), Err(OidcError::MissingRole));
    assert_eq!(OidcError::MissingRole.status(), 500);
}

/// The two account rules: the only user is never reassigned, and an existing account
/// is adopted rather than recreated (its password must survive).
#[test]
fn the_first_user_keeps_their_role_and_an_existing_account_is_adopted() {
    let granted = grants();
    let facts = facts(&granted);
    let config = crate::oidc::test_support::config();
    let policy = AccountPolicy { config: &config, roles: &facts };
    let who = identity("owner@b.co", &["admins"]);

    let only = ExistingAccount { user_id: "u1".into(), role_id: "admin".into(), only_user: true };
    assert_eq!(
        policy.plan(&who, "viewer", Some(&only)),
        Ok(UserPlan::Keep { user_id: "u1".into() })
    );

    let second = ExistingAccount { user_id: "u2".into(), role_id: "viewer".into(), only_user: false };
    assert_eq!(
        policy.plan(&who, "admin", Some(&second)),
        Ok(UserPlan::Reassign { user_id: "u2".into(), role_id: "admin".into() })
    );
    assert_eq!(
        policy.plan(&who, "viewer", Some(&second)),
        Ok(UserPlan::Keep { user_id: "u2".into() })
    );
}

/// Auto-creation is on by default but can be off, and a created account gets a
/// placeholder no password can match.
#[test]
fn a_new_account_is_created_with_an_unusable_password_placeholder() {
    let granted = grants();
    let facts = facts(&granted);
    let mut config = crate::oidc::test_support::config();
    let policy = AccountPolicy { config: &config, roles: &facts };
    let UserPlan::Create { password_hash, role_id, email, .. } =
        policy.plan(&identity("new@b.co", &[]), "operator", None).expect("creates")
    else {
        panic!("a new identity creates an account");
    };
    assert_eq!(email, "new@b.co");
    assert_eq!(role_id, "operator");
    assert!(password_hash.starts_with(crate::password::SSO_HASH_PREFIX));
    assert!(!crate::password::is_local_password_hash(&password_hash));

    config.auto_create = false;
    let policy = AccountPolicy { config: &config, roles: &facts };
    assert!(matches!(
        policy.plan(&identity("new@b.co", &[]), "operator", None),
        Err(OidcError::Forbidden(_))
    ));
    // A role that does not exist cannot be assigned, even for an existing account.
    assert_eq!(
        policy.plan(&identity("new@b.co", &[]), "no-such-role", None),
        Err(OidcError::MissingRole)
    );
}

/// The role claim may be an array or a delimited string, and both are lowercased
/// because the mapping keys are.
#[test]
fn the_role_claim_accepts_a_list_or_a_delimited_string() {
    assert_eq!(claim_list(Some(&serde_json::json!(["Admins", " staff "]))), vec!["admins", "staff"]);
    assert_eq!(claim_list(Some(&serde_json::json!("Admins, staff;ops"))), vec!["admins", "staff", "ops"]);
    assert!(claim_list(Some(&serde_json::json!(5))).is_empty());
    assert!(claim_list(None).is_empty());
}
