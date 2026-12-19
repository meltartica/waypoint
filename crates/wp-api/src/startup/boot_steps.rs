//! The four boot steps `main` runs, over the composed application state.
//!
//! `startup::boot` owns the **order** and `BootHooks` owns the four names; this is the
//! implementation that touches Postgres and spawns timers. It lives in its own file
//! because the composition root is about which collaborator belongs to which group, and a
//! step that reads tables is a different job.
//!
//! ## All four steps are real
//!
//! - `migrate_schema` applies the migrations embedded in `wp-db`, and is the only fatal
//!   step: roles seeding, the settings snapshot and every loop read a table, so a schema
//!   this build cannot apply ends the boot instead of turning every request into `column
//!   does not exist`.
//! - `ensure_system_roles` seeds the three built-in roles through
//!   [`crate::wiring::role_seed`]. Without it a fresh database has a `roles` table and no
//!   rows, and because registration refuses once any user exists the instance has no way
//!   in. A failure is reported, never fatal: a database blip must not become a crash loop
//!   when the next boot retries.
//! - `load_instance_settings` reads `system_settings` into the snapshot, so an operator's
//!   stored value wins over the environment default it was seeded from. A read failure
//!   keeps the environment defaults in force and reports `0`, which is visible in the boot
//!   log rather than silent.
//! - `start_background_work` starts the five once-only loops from [`crate::jobs`] and
//!   **keeps their handles**, so `main` can drain them on `SIGTERM` and report a dead loop
//!   instead of answering `ok` forever.
//!
//! ## Why the handles are taken and not returned
//!
//! `BootReport` is `Clone + PartialEq` — it is a value a test asserts on — and a
//! `JoinHandle` is neither. The handle therefore travels beside the report, through
//! [`BootSteps::take_background`], which also means a caller that ignores it (every test)
//! is not storing a timer it never stops.

use std::sync::{Arc, Mutex, RwLock};

use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_admin::settings::{Env, Snapshot};

use crate::jobs::{self, Background};
use crate::state::AppState;

use super::BootHooks;

/// The boot steps over the composed state.
pub struct BootSteps {
    pool: PgPool,
    settings: Arc<RwLock<Snapshot>>,
    env: Arc<dyn Env + Send + Sync>,
    /// The state the loops are spawned over. `None` only when a caller built the steps
    /// without one, which starts nothing rather than half a loop.
    state: Option<Arc<AppState>>,
    /// The started loops, until `main` takes them.
    background: Mutex<Option<Background>>,
}

impl BootSteps {
    /// The hooks over the composed state.
    ///
    /// Taken from `AppState` rather than from the composition root so the handles are the
    /// ones the request path uses: a second `RwLock` here would be a second snapshot, and
    /// a setting written through the dashboard would never reach the timers that read it.
    pub fn from_state(state: &Arc<AppState>) -> Self {
        Self {
            pool: state.infra.pool.clone(),
            settings: state.admin.settings.clone(),
            env: state.admin.settings_env.clone(),
            state: Some(state.clone()),
            background: Mutex::new(None),
        }
    }

    /// The started loops, once.
    ///
    /// Takes rather than borrows: a `Background` is stopped by consuming it, and a second
    /// caller holding a clone would be able to abort loops the first still believes run.
    pub fn take_background(&self) -> Option<Background> {
        self.background
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .take()
    }
}

impl BootHooks for BootSteps {
    fn migrate_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            // A transaction-mode pooler cannot run this: the migrator takes a session-scoped
            // advisory lock and applies DDL. With the `pooling` profile the app talks to
            // pgbouncer, so `WAYPOINT_DIRECT_DATABASE_URL` names Postgres itself and the
            // migration borrows exactly one connection from it and gives it back.
            let direct = self
                .state
                .as_ref()
                .and_then(|state| state.infra.config.direct_database_url.clone());
            match direct {
                Some(url) => {
                    let settings = wp_db::PoolSettings {
                        max_connections: 1,
                        ..wp_db::PoolSettings::for_mode(wp_db::PoolMode::Direct)
                    };
                    let pool = wp_db::build(&url, &settings).map_err(|err| err.to_string())?;
                    let outcome = wp_db::pool::migrate(&pool).await.map_err(|err| err.to_string());
                    pool.close().await;
                    outcome
                }
                None => wp_db::pool::migrate(&self.pool)
                    .await
                    .map_err(|err| err.to_string()),
            }
        })
    }

    fn ensure_system_roles(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let report = crate::wiring::role_seed::seed(&self.pool).await?;
            if report.was_noop() {
                tracing::info!("the three built-in roles were already seeded; nothing written");
            } else {
                tracing::info!(
                    created = report.created,
                    system_flag_restored = report.marked,
                    "seeded the built-in roles"
                );
            }
            Ok(())
        })
    }


    fn load_instance_settings(&self) -> BoxFuture<'_, usize> {
        Box::pin(async move {
            let rows = match sqlx::query_as::<_, wp_db::models::system_setting::SystemSettingRow>(
                crate::wiring::setting_store::LOAD_SQL,
            )
            .fetch_all(&self.pool)
            .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "the stored instance settings could not be read; the environment defaults stay in force"
                    );
                    return 0;
                }
            };
            let Ok(mut snapshot) = self.settings.write() else {
                tracing::warn!("the settings snapshot was poisoned; the defaults stay in force");
                return 0;
            };
            snapshot.load(&rows, self.env.as_ref());
            // `stored_count` and not `rows.len()`: a stored row for a key this build no
            // longer declares is ignored by `load`, and counting it would report a value
            // in force that nothing ever reads.
            snapshot.stored_count()
        })
    }

    fn start_background_work(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let Some(state) = self.state.clone() else {
                tracing::warn!("no state to start the background loops over");
                return;
            };
            let background = jobs::start(state);
            tracing::info!(loops = background.len(), names = ?background.names(), "the background work started");
            *self.background.lock().unwrap_or_else(|poison| poison.into_inner()) =
                Some(background);
        })
    }
}
