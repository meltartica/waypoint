//! Who a stranger becomes: role resolution and account creation for SSO.
//!
//! The assertions live in their own file so the code above stays inside the
//! three-hundred-line budget a module here is held to.
use super::*;
use crate::oidc::config::OidcConfig;
use crate::oidc::identity::Identity;
use crate::test_support::block_on;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// The rows, as a map: enough to prove every rule without a database.
struct Fake {
    roles: Vec<&'static str>,
    users: Mutex<Vec<(String, String, Option<String>)>>,
    created: Mutex<usize>,
    moved: Mutex<usize>,
    count_fails: bool,
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            roles: vec!["admin", "viewer"],
            users: Mutex::new(Vec::new()),
            created: Mutex::new(0),
            moved: Mutex::new(0),
            count_fails: false,
        }
    }
}

impl SsoDirectory for Fake {
    fn role_id<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            self.roles
                .iter()
                .find(|held| **held == name)
                .map(|held| format!("role-{held}"))
        })
    }

    fn user_count<'a>(&'a self) -> BoxFuture<'a, Option<i64>> {
        Box::pin(async move {
            if self.count_fails {
                return None;
            }
            Some(self.users.lock().expect("mutex").len() as i64)
        })
    }

    fn find_user<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<SsoUser>> {
        Box::pin(async move {
            self.users
                .lock()
                .expect("mutex")
                .iter()
                .find(|(_, address, _)| address == email)
                .map(|(user_id, _, role_id)| SsoUser {
                    user_id: user_id.clone(),
                    role_id: role_id.clone(),
                })
        })
    }

    fn set_role<'a>(&'a self, user_id: &'a str, role_id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            *self.moved.lock().expect("mutex") += 1;
            if let Some(row) =
                self.users.lock().expect("mutex").iter_mut().find(|(id, _, _)| id == user_id)
            {
                row.2 = Some(role_id.to_owned());
            }
        })
    }

    fn create_user<'a>(&'a self, new: &'a NewSsoUser) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            *self.created.lock().expect("mutex") += 1;
            let id = format!("u{}", self.created.lock().expect("mutex"));
            self.users.lock().expect("mutex").push((
                id.clone(),
                new.email.clone(),
                Some(new.role_id.clone()),
            ));
            Some(id)
        })
    }
}

fn config(allowed_domains: &[&str], allowed_groups: &[&str]) -> OidcConfig {
    OidcConfig {
        issuer: "https://idp.example".into(),
        client_id: "client".into(),
        client_secret: None,
        redirect_uri: "https://gw.example/auth/oidc/callback".into(),
        scopes: "openid email".into(),
        button_label: "Sign in".into(),
        role_claim: "groups".into(),
        role_map: BTreeMap::from([("admins".to_owned(), "admin".to_owned())]),
        default_role: "viewer".into(),
        auto_create: true,
        allowed_domains: allowed_domains.iter().map(|d| (*d).to_owned()).collect(),
        allowed_groups: allowed_groups.iter().map(|g| (*g).to_owned()).collect(),
    }
}

fn identity(email: &str, groups: &[&str]) -> Identity {
    Identity {
        subject: "sub-1".into(),
        email: email.into(),
        name: Some("Person".into()),
        groups: groups.iter().map(|g| (*g).to_owned()).collect(),
    }
}

/// A mapped group wins, and it wins by naming a role that exists.
#[test]
fn a_mapped_group_chooses_its_role() {
    let directory = Fake::default();
    let chosen = block_on(resolve_role(&config(&[], &[]), &identity("a@b.c", &["admins"]), &directory));
    assert_eq!(chosen, Ok("admin".to_owned()));
}

/// A mapping to a role the gateway no longer has is skipped, and the fallback applies:
/// writing the unknown name would fail the insert or be dropped, depending on the
/// spelling, and both leave the user in a state nobody chose.
#[test]
fn a_mapping_to_a_deleted_role_falls_through_to_the_default() {
    let directory = Fake::default();
    let mut config = config(&[], &[]);
    config.role_map.insert("ghosts".into(), "vanished".into());
    let chosen = block_on(resolve_role(&config, &identity("a@b.c", &["ghosts"]), &directory));
    assert_eq!(chosen, Ok("viewer".to_owned()));
}

/// The domain and group lists decide **whether** there is a sign-in, so they are
/// checked before the role mapping answers **what** it gets.
#[test]
fn a_domain_or_group_that_is_not_allowed_refuses_the_sign_in() {
    let directory = Fake::default();
    let domain_limited = config(&["ok.example"], &[]);
    assert_eq!(
        block_on(resolve_role(&domain_limited, &identity("a@elsewhere.io", &["admins"]), &directory)),
        Err(SsoRefusal::DomainNotAllowed("elsewhere.io".to_owned()))
    );
    assert!(block_on(resolve_role(&domain_limited, &identity("a@ok.example", &[]), &directory)).is_ok());

    let group_limited = config(&[], &["admins"]);
    assert_eq!(
        block_on(resolve_role(&group_limited, &identity("a@b.c", &["staff"]), &directory)),
        Err(SsoRefusal::GroupNotAllowed)
    );
    assert!(block_on(resolve_role(&group_limited, &identity("a@b.c", &["admins"]), &directory)).is_ok());
    assert_eq!(SsoRefusal::GroupNotAllowed.code(), "group_not_allowed");
}

/// A fallback role that does not exist is a refusal, not a sign-in with no role.
#[test]
fn a_missing_default_role_refuses_the_sign_in() {
    let directory = Fake { roles: vec!["admin"], ..Fake::default() };
    let config = config(&[], &[]);
    assert_eq!(
        block_on(resolve_role(&config, &identity("a@b.c", &[]), &directory)),
        Err(SsoRefusal::DefaultRoleMissing("viewer".to_owned()))
    );
}

/// A first sign-in creates the account, with the placeholder that no password
/// comparison can match.
#[test]
fn a_first_sign_in_creates_the_account() {
    let directory = Fake::default();
    let result = block_on(upsert_user(&config(&[], &[]), &identity("a@b.c", &[]), "viewer", &directory));
    assert_eq!(result, Ok(Provisioned::Created { user_id: "u1".to_owned() }));
    assert_eq!(*directory.created.lock().expect("mutex"), 1);
    let rows = directory.users.lock().expect("mutex").clone();
    assert_eq!(rows[0].2.as_deref(), Some("role-viewer"));
}

/// Automatic creation off means no account, and the reason says so rather than leaving
/// the reader to guess why a valid identity was refused.
#[test]
fn a_stranger_is_refused_when_creation_is_off() {
    let directory = Fake::default();
    let mut config = config(&[], &[]);
    config.auto_create = false;
    assert_eq!(
        block_on(upsert_user(&config, &identity("a@b.c", &[]), "viewer", &directory)),
        Err(SsoRefusal::NoAccount)
    );
    assert_eq!(*directory.created.lock().expect("mutex"), 0);
}

/// **The rule that protects the owner**: the only account on the gateway keeps its
/// role whatever the IdP maps it to, so an IdP that answers `viewer` cannot demote the
/// person who set the gateway up.
#[test]
fn the_only_account_keeps_its_role() {
    let directory = Fake::default();
    directory.users.lock().expect("mutex").push(("u1".into(), "owner@b.c".into(), Some("role-admin".into())));
    let result = block_on(upsert_user(&config(&[], &[]), &identity("owner@b.c", &["admins"]), "viewer", &directory));
    assert_eq!(result, Ok(Provisioned::Existing { user_id: "u1".to_owned() }));
    assert_eq!(*directory.moved.lock().expect("mutex"), 0, "the owner was demoted");
}

/// A count that could not be read is **not** a count of one: the same protection has to
/// fail closed, or a database hiccup becomes the moment the owner loses admin.
#[test]
fn an_unreadable_count_does_not_demote_anyone() {
    let directory = Fake { count_fails: true, ..Fake::default() };
    directory.users.lock().expect("mutex").push(("u1".into(), "owner@b.c".into(), Some("role-admin".into())));
    let outcome = block_on(upsert_user(&config(&[], &[]), &identity("owner@b.c", &[]), "viewer", &directory));
    assert!(matches!(outcome, Ok(Provisioned::Existing { .. })), "{outcome:?}");
    assert_eq!(*directory.moved.lock().expect("mutex"), 0);
}

/// With somebody else already on the gateway, the mapped role does apply — the
/// protection is about the sole account, not about everyone.
#[test]
fn a_second_account_follows_the_mapping() {
    let directory = Fake::default();
    {
        let mut rows = directory.users.lock().expect("mutex");
        rows.push(("u1".into(), "owner@b.c".into(), Some("role-admin".into())));
        rows.push(("u2".into(), "staff@b.c".into(), Some("role-viewer".into())));
    }
    let outcome = block_on(upsert_user(&config(&[], &[]), &identity("staff@b.c", &["admins"]), "admin", &directory));
    assert!(outcome.is_ok(), "{outcome:?}");
    assert_eq!(*directory.moved.lock().expect("mutex"), 1);
    let rows = directory.users.lock().expect("mutex").clone();
    assert_eq!(rows[1].2.as_deref(), Some("role-admin"));
}
