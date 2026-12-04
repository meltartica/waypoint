//! Writing the role seed plan into `roles`.
//!
//! `wp_auth::seed` decides; this executes. The split is not decoration: the decision
//! is the part with the rules (idempotent, never rewrite an edited role, restore a
//! lost `system` flag) and it is tested without a database there, while everything
//! here is a statement and a row count.
//!
//! ## Why a boot step at all
//!
//! A fresh database has a `roles` table and no rows, and first-run registration
//! connects the first user to `admin`. Without the seed the very first
//! `POST /auth/register` fails on the foreign key, and because registration refuses
//! once any user exists the instance has no way in. That is why this runs before the
//! router serves anything (`startup.rs` calls it before the workers) rather than
//! lazily on the first failed insert.
//!
//! ## What it will not do
//!
//! It never rewrites permissions. An existing role is left exactly as the operator
//! left it, including a trimmed `operator` and a tightened `viewer`: a restart that
//! widened a role back to its template is the same bug as a control nobody reads,
//! seen from the other side. The one write to an existing row turns `system` back on,
//! because a seeded name without that flag is deletable and deleting the last role
//! that can administer roles is unrecoverable from the dashboard.
//!
//! Every statement is written so a second boot is a no-op: `ON CONFLICT DO NOTHING`
//! for the create, and `AND NOT system` on the update, so the plan's `Keep` is
//! genuinely zero rows written rather than one identical row re-written.

use sqlx::PgPool;

use wp_auth::seed::{plan_provides_bootstrap, plan_seed, SeedStep, BOOTSTRAP_ROLE};
use wp_auth::roles::RoleFacts;

/// Every role row. Not a page: a name lookup against a partial list would try to
/// re-create a role that already exists and fail on the unique constraint.
const ALL_ROLES: &str = "SELECT * FROM roles";

/// `ON CONFLICT (name) DO NOTHING` rather than letting the insert fail: two replicas
/// booting at once both read an empty table, and the loser of that race must not turn
/// a successful start into an error.
const CREATE_ROLE: &str = "INSERT INTO roles (id, name, label, description, permissions, system, created_at, updated_at) \
     VALUES ($1, $2, $3, $4, $5, TRUE, NOW(), NOW()) ON CONFLICT (name) DO NOTHING";

/// `AND NOT system` keeps the plan's `Keep` genuinely zero-rows.
const MARK_SYSTEM: &str = "UPDATE roles SET system = TRUE, updated_at = NOW() WHERE name = $1 AND NOT system";

/// What one seed run did.
///
/// Counted rather than merely reported as success because the numbers are the only
/// evidence from outside: a first boot creating three roles and a fifth boot creating
/// none are both `Ok(())`, and the difference is what an operator wants in the log.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SeedReport {
    /// Roles inserted this run.
    pub created: usize,
    /// Existing roles whose `system` flag was restored.
    pub marked: usize,
}

impl SeedReport {
    /// True when the seed found the database already seeded.
    #[must_use]
    pub fn was_noop(self) -> bool {
        self.created == 0 && self.marked == 0
    }
}

/// Seed the three built-in roles into `roles`.
///
/// # Errors
///
/// Returns a message when the roles cannot be read or a step cannot be written. A
/// caller must treat that as fatal: continuing would serve a dashboard whose first
/// registration has no role to attach to, and the failure would surface later as a
/// 500 on the one form that has no alternative.
pub async fn seed(pool: &PgPool) -> Result<SeedReport, String> {
    let rows = sqlx::query_as::<_, wp_db::models::role::RoleRow>(ALL_ROLES)
        .fetch_all(pool)
        .await
        .map_err(|err| format!("reading roles: {err}"))?;

    let facts: Vec<RoleFacts<'_>> = rows.iter().map(RoleFacts::from).collect();
    let plan = plan_seed(&facts);

    // Checked before the first write, not after: a plan that cannot provide the
    // bootstrap role means registration will fail on the foreign key, and the useful
    // moment to say so is before this has created two of the three roles.
    if !plan_provides_bootstrap(&plan) {
        return Err(format!(
            "the seed plan does not provide the bootstrap role `{BOOTSTRAP_ROLE}`, so the first registration would fail"
        ));
    }

    let mut report = SeedReport::default();
    for step in &plan {
        match step {
            SeedStep::Keep { .. } => {}
            SeedStep::MarkSystem { name } => {
                let done = sqlx::query(MARK_SYSTEM)
                    .bind(*name)
                    .execute(pool)
                    .await
                    .map_err(|err| format!("restoring the system flag on `{name}`: {err}"))?;
                report.marked += done.rows_affected() as usize;
            }
            SeedStep::Create { template } => {
                let permissions: Vec<String> =
                    template.permissions.iter().map(|key| (*key).to_owned()).collect();
                let done = sqlx::query(CREATE_ROLE)
                    .bind(uuid::Uuid::new_v4().to_string())
                    .bind(template.id)
                    .bind(template.label)
                    .bind(template.description)
                    .bind(&permissions)
                    .execute(pool)
                    .await
                    .map_err(|err| format!("creating the role `{}`: {err}", template.id))?;
                report.created += done.rows_affected() as usize;
            }
        }
    }

    Ok(report)
}

#[cfg(test)]
mod tests;
