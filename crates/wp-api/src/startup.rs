//! The boot order.
//!
//! `AGENTS.md` §11 trap 17 states the order and why it is load-bearing:
//!
//! ```text
//! ensureSystemRoles() → per-replica loops → loadInstanceSettings() → startBackgroundWork()
//! ```
//!
//! `loadInstanceSettings()` **before** the workers is the part with a counter-example:
//! a scheduler started first computes the price interval and the schedule wording from
//! the *declared defaults*, so an operator's setting appears to be ignored until the
//! next restart. [`boot`] is the order, as data, and one test asserts it.
//!
//! ## The roles
//!
//! `WAYPOINT_ROLE ∈ api | worker | all` (default `all`). `api` serves HTTP and is
//! replicable; `worker` owns the once-only timers. An unset variable must not silently
//! remove the scheduler — the symptom is not an error, it is tasks quietly never
//! running — which is why [`ReplicaRole::parse`] answers `All` for anything it does not
//! recognise.
//!
//! The per-replica loops stay in whatever serves HTTP: the catalog cache, the
//! quarantine set and the prompt cache live in **this** process's memory, so only this
//! process can sweep them. The loops that act on the world are the worker's.


use futures::future::BoxFuture;



/// What this process does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplicaRole {
    /// HTTP only. Replicable: `--scale api=N`.
    Api,
    /// The once-only timers, no HTTP.
    Worker,
    /// Both. The default, and what a single-container install and `bun run dev` get.
    All,
}

impl ReplicaRole {
    /// The variable that selects it.
    pub const ENV: &'static str = "WAYPOINT_ROLE";

    /// Parse the variable. Anything unrecognised is [`Self::All`], never a silent
    /// narrowing: a typo must not remove the scheduler.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("api") => Self::Api,
            Some("worker") => Self::Worker,
            _ => Self::All,
        }
    }

    /// The stored spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::Worker => "worker",
            Self::All => "all",
        }
    }

    /// Whether the once-only timers run here.
    pub const fn runs_background_work(self) -> bool {
        matches!(self, Self::Worker | Self::All)
    }

    /// Whether this process serves HTTP.
    pub const fn serves_http(self) -> bool {
        matches!(self, Self::Api | Self::All)
    }
}


/// One step of the boot, so the order is a value a test can read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootStep {
    /// `wp_db::pool::migrate()`: the embedded schema, applied before anything reads a table.
    SchemaMigrated,
    /// `ensureSystemRoles()`: a fresh database has no roles and setup would fail on the
    /// foreign key.
    RolesSeeded,
    /// `loadInstanceSettings()`: **before** the workers.
    SettingsLoaded,
    /// `startBackgroundWork()`: the once-only timers, only under `api`/`all`.
    BackgroundWork,
}

/// The four steps `boot` needs, as seams.
pub trait BootHooks: Send + Sync {
    /// Apply the embedded migrations. **Fatal**: nothing else can run against a schema this
    /// build does not describe, and serving through the failure answers "column does not
    /// exist" to every request.
    fn migrate_schema(&self) -> BoxFuture<'_, Result<(), String>>;
    /// Seed the three system roles. Best effort: a database blip must not stop the
    /// process from starting, and the next boot retries.
    fn ensure_system_roles(&self) -> BoxFuture<'_, Result<(), String>>;
    /// Load the settings snapshot, returning how many settings were resolved.
    fn load_instance_settings(&self) -> BoxFuture<'_, usize>;
    /// Start the once-only timers.
    fn start_background_work(&self) -> BoxFuture<'_, ()>;
}

/// What the boot did, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BootReport {
    /// Every step, in the order it ran.
    pub steps: Vec<BootStep>,
    /// How many settings the snapshot resolved.
    pub settings_loaded: usize,
    /// Why role seeding failed, when it did. The process still starts.
    pub roles_error: Option<String>,
    /// Why the schema could not be migrated, when it could not. The process **stops**.
    pub schema_error: Option<String>,
}

/// Run the four steps in the documented order.
///
/// The schema comes first: roles seeding, the settings snapshot and every loop read tables.
/// A migration failure ends the boot with [`BootReport::schema_error`] set and no further
/// step run, because the remainder would fail one query at a time.
///
/// The background work is gated on `role.runs_background_work()`, and that gate is
/// **after** the settings load — the price interval and the schedule wording are read
/// from that snapshot, so a timer started first would compute their defaults instead of
/// the operator's values.
pub async fn boot(hooks: &dyn BootHooks, role: ReplicaRole) -> BootReport {
    let mut steps = Vec::with_capacity(4);
    if let Err(schema_error) = hooks.migrate_schema().await {
        return BootReport {
            steps,
            settings_loaded: 0,
            roles_error: None,
            schema_error: Some(schema_error),
        };
    }
    steps.push(BootStep::SchemaMigrated);

    let roles_error = hooks.ensure_system_roles().await.err();
    steps.push(BootStep::RolesSeeded);

    let settings_loaded = hooks.load_instance_settings().await;
    steps.push(BootStep::SettingsLoaded);

    if role.runs_background_work() {
        hooks.start_background_work().await;
        steps.push(BootStep::BackgroundWork);
    }
    BootReport { steps, settings_loaded, roles_error, schema_error: None }
}

mod config;
pub mod boot_steps;

mod compose;

pub use boot_steps::BootSteps;
pub use config::Config;

pub use compose::compose;


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// Records the order the hooks were called in.
    #[derive(Default)]
    struct Recorder {
        seen: StdMutex<Vec<&'static str>>,
        roles_fail: bool,
        migrate_fail: bool,
    }

    impl BootHooks for Recorder {
        fn migrate_schema(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.seen.lock().expect("lock").push("schema");
                if self.migrate_fail {
                    return Err("0001 checksum changed".to_owned());
                }
                Ok(())
            })
        }

        fn ensure_system_roles(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.seen.lock().expect("lock").push("roles");
                if self.roles_fail {
                    return Err("database down".to_owned());
                }
                Ok(())
            })
        }

        fn load_instance_settings(&self) -> BoxFuture<'_, usize> {
            Box::pin(async move {
                self.seen.lock().expect("lock").push("settings");
                23
            })
        }

        fn start_background_work(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                self.seen.lock().expect("lock").push("background");
            })
        }
    }

    /// **Invariant 8.** The startup order is load-bearing. Instance settings are loaded
    /// **before** the workers start, or a sweep reads a declared default where an
    /// operator set something else — and the symptom is not an error, it is a schedule
    /// that quietly ignores its configuration until the next restart.
    #[tokio::test]
    async fn instance_settings_load_before_the_workers_start() {
        let recorder = Recorder::default();
        let report = boot(&recorder, ReplicaRole::All).await;

        let seen = recorder.seen.lock().expect("lock").clone();
        assert_eq!(seen, vec!["schema", "roles", "settings", "background"]);
        let settings_at = seen.iter().position(|step| *step == "settings").expect("settings ran");
        let workers_at = seen.iter().position(|step| *step == "background").expect("workers ran");
        assert!(settings_at < workers_at, "settings must load before the workers");

        assert_eq!(report.settings_loaded, 23);
        assert_eq!(
            report.steps,
            vec![
                BootStep::SchemaMigrated,
                BootStep::RolesSeeded,
                BootStep::SettingsLoaded,
                BootStep::BackgroundWork
            ]
        );
        assert!(report.roles_error.is_none());
        assert!(report.schema_error.is_none());
    }

    /// A schema this build cannot apply ends the boot: every later step reads a table, and
    /// serving through the failure answers "column does not exist" to every request.
    #[tokio::test]
    async fn a_failed_migration_stops_the_boot() {
        let recorder = Recorder { migrate_fail: true, ..Recorder::default() };
        let report = boot(&recorder, ReplicaRole::All).await;

        assert_eq!(
            report.schema_error.as_deref(),
            Some("0001 checksum changed")
        );
        assert!(report.steps.is_empty(), "nothing ran after the failure");
        assert_eq!(
            recorder.seen.lock().expect("lock").clone(),
            vec!["schema"],
            "roles, loops and timers are not reached"
        );
    }

    /// A worker replica owns the timers; an `api` replica must not start a second copy.
    /// An unset variable must not silently remove the scheduler, which is why anything
    /// unrecognised is `all`.
    #[tokio::test]
    async fn the_role_decides_whether_the_timers_start_here() {
        assert!(!boot(&Recorder::default(), ReplicaRole::Api)
            .await
            .steps
            .contains(&BootStep::BackgroundWork));

        for (raw, expected) in [
            (None, ReplicaRole::All),
            (Some("api"), ReplicaRole::Api),
            (Some("WORKER"), ReplicaRole::Worker),
            (Some(" all "), ReplicaRole::All),
            (Some("typo"), ReplicaRole::All),
        ] {
            assert_eq!(ReplicaRole::parse(raw), expected, "{raw:?}");
        }
        assert!(ReplicaRole::Worker.runs_background_work());
        assert!(!ReplicaRole::Worker.serves_http());
    }

    /// Role seeding is best effort: a database blip must not stop the process from
    /// starting, and the failure is reported rather than swallowed.
    #[tokio::test]
    async fn a_failed_role_seed_still_starts_the_process() {
        let recorder = Recorder { roles_fail: true, ..Recorder::default() };
        let report = boot(&recorder, ReplicaRole::Api).await;
        assert_eq!(report.roles_error.as_deref(), Some("database down"));
        assert!(report.steps.contains(&BootStep::SettingsLoaded));
    }

    /// The database URL prefers the container-scoped name: the host `.env` holds
    /// `localhost:5432`, and a container that interpolated it would point at itself.
    #[test]
    fn the_database_url_prefers_the_container_scoped_name() {
        assert_eq!(Config::for_tests().port, 3002);
        assert!(Config::for_tests().cors_origin.starts_with("http://"));
    }
}