//! Seeding the three built-in roles.
//!
//! Ported from `apps/api/src/services/roles-seed.ts`.
//!
//! ## Why this must exist, and why it must run first
//!
//! A fresh database has a `roles` table and no rows, and registration connects the
//! first user to `admin`. Without the seed, first-run setup fails on the foreign key
//! and there is **no way in** — so `ensureSystemRoles()` runs at boot, before
//! first-run registration (`AGENTS.md` §11 trap 17, startup order). [`plan_seed`] is
//! the decision; writing the rows is the caller's job, which is what keeps this
//! testable without a database.
//!
//! ## Idempotent and non-destructive
//!
//! An existing role is left alone. That is the whole value: an operator who trimmed
//! `operator` down to what they actually use must not find it widened back on the
//! next restart, and one who tightened `viewer` must not find it loosened. Templates
//! added in a later release are created; existing ones are never rewritten.
//!
//! The one write the plan does perform on an existing row is turning `system` back
//! on. A role that carries a seeded name is the role the delete guard protects, and a
//! row that lost the flag (an old import, a hand-written insert) would be deletable —
//! which is how an instance loses its only administrator role and cannot recreate it.

use wp_types::{RoleTemplate, ROLE_TEMPLATES};

use crate::roles::RoleFacts;

/// The role first-run registration connects the first user to.
///
/// Named here because the seed's reason for existing is this dependency: the first
/// user gets `admin`, so `admin` must be a row before the first user is created.
pub const BOOTSTRAP_ROLE: &str = "admin";

/// One decision about one template.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeedStep<'a> {
    /// Already present and already a system role: change nothing.
    Keep {
        /// The role's name.
        name: &'a str,
    },
    /// Present but missing the `system` flag: restore it, touch nothing else.
    MarkSystem {
        /// The role's name.
        name: &'a str,
    },
    /// Absent: create it from the template.
    Create {
        /// The template to insert.
        template: &'static RoleTemplate,
    },
}

impl SeedStep<'_> {
    /// The role name this step is about.
    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Self::Keep { name } | Self::MarkSystem { name } => name,
            Self::Create { template } => template.id,
        }
    }
}

/// Decide what the seed must do, given the roles that already exist.
///
/// `existing` is every role row, not a page: a name lookup against a partial list
/// would re-create a role that is already there and fail on the unique constraint.
#[must_use]
pub fn plan_seed<'a>(existing: &'a [RoleFacts<'a>]) -> Vec<SeedStep<'a>> {
    ROLE_TEMPLATES
        .iter()
        .map(|template| match existing.iter().find(|row| row.name == template.id) {
            Some(row) if row.system => SeedStep::Keep { name: row.name },
            Some(row) => SeedStep::MarkSystem { name: row.name },
            None => SeedStep::Create { template },
        })
        .collect()
}

/// Whether this plan leaves the bootstrap role present.
///
/// The API asserts this before it starts serving: a plan that neither keeps nor
/// creates `admin` means first-run registration will fail on a foreign key, and that
/// should be a startup error rather than a 500 on the one form that has no
/// alternative.
#[must_use]
pub fn plan_provides_bootstrap(plan: &[SeedStep<'_>]) -> bool {
    plan.iter().any(|step| {
        matches!(step, SeedStep::Create { .. } | SeedStep::Keep { .. })
            && step.name() == BOOTSTRAP_ROLE
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts<'a>(
        names: &'a [String],
        grants: &'a [Vec<String>],
        systems: &'a [bool],
    ) -> Vec<RoleFacts<'a>> {
        names
            .iter()
            .enumerate()
            .map(|(index, name)| RoleFacts {
                id: name,
                name,
                permissions: &grants[index],
                system: systems[index],
            })
            .collect()
    }

    /// A fresh database gets all three roles, `admin` among them — which is what
    /// first-run registration depends on.
    #[test]
    fn an_empty_database_gets_the_bootstrap_role_that_registration_needs() {
        let plan = plan_seed(&[]);
        assert_eq!(plan.len(), ROLE_TEMPLATES.len());
        assert!(plan.iter().all(|step| matches!(step, SeedStep::Create { .. })));
        let names: Vec<&str> = plan.iter().map(SeedStep::name).collect();
        assert_eq!(names, vec!["viewer", "operator", BOOTSTRAP_ROLE]);
        assert!(plan_provides_bootstrap(&plan));
        // The template the first user is connected to exists in the plan with the
        // wildcard, so the owner can actually administer the gateway.
        let SeedStep::Create { template } = plan.last().expect("admin step") else {
            panic!("admin must be created");
        };
        assert_eq!(template.permissions, &[wp_types::WILDCARD]);
    }

    /// Idempotent: a second run decides nothing. Non-destructive: an edited role keeps
    /// its edits, because the plan never carries a template's permissions for a row
    /// that already exists.
    #[test]
    fn a_second_run_changes_nothing_and_never_rewrites_an_edited_role() {
        let names: Vec<String> = ROLE_TEMPLATES.iter().map(|t| t.id.to_owned()).collect();
        let grants: Vec<Vec<String>> = vec![
            vec!["accounts.view".into()],
            vec!["usage.view".into()],
            vec![wp_types::WILDCARD.into()],
        ];
        let systems = vec![true, true, true];
        let rows = facts(&names, &grants, &systems);
        let plan = plan_seed(&rows);
        assert!(plan.iter().all(|step| matches!(step, SeedStep::Keep { .. })));
        assert!(plan_provides_bootstrap(&plan));
        // Nothing in the plan mentions the trimmed operator's permissions.
        for step in &plan {
            assert!(!matches!(step, SeedStep::Create { .. }));
        }
    }

    /// A seeded name without the flag is repaired, so the delete guard holds — and
    /// nothing else about the row is touched.
    #[test]
    fn a_seeded_name_without_the_system_flag_is_marked_not_rewritten() {
        let names: Vec<String> = vec!["operator".to_owned(), BOOTSTRAP_ROLE.to_owned()];
        let grants: Vec<Vec<String>> = vec![vec!["accounts.manage".into()], vec![wp_types::WILDCARD.into()]];
        let systems = vec![false, true];
        let rows = facts(&names, &grants, &systems);
        let plan = plan_seed(&rows);
        assert_eq!(plan[1], SeedStep::MarkSystem { name: "operator" });
        assert_eq!(plan[2], SeedStep::Keep { name: BOOTSTRAP_ROLE });
        assert_eq!(plan[0].name(), "viewer", "a missing template is still created");
        assert!(plan_provides_bootstrap(&plan));
    }

    /// A plan that forgot `admin` must be detectable, or the failure shows up as a
    /// foreign-key error on the first registration.
    #[test]
    fn a_plan_without_the_bootstrap_role_is_visible_before_it_is_used() {
        let plan = vec![SeedStep::Keep { name: "viewer" }];
        assert!(!plan_provides_bootstrap(&plan));
    }
}
