//! The binary: read the environment, build the pool, install logging, serve.
//!
//! Eight steps, in the order `AGENTS.md` §11 trap 17 requires, and every one is a
//! decision rather than boilerplate:
//!
//! 1. **Logging first**, so a failure in any later step is visible.
//! 2. **The config**, once: a variable read at two call sites is a variable that can
//!    disagree with itself.
//! 3. **`JWT_SECRET`, and it has no fallback.** A default would be a silent total auth
//!    bypass, so a missing key is a refusal to start that names the variable.
//! 4. **The pool, lazily.** It never connects here: a boot that awaited a connection
//!    turns a database blip into a crash loop, and `healthz` exists to report readiness.
//! 5. **The state**, composed by [`wp_api::startup::compose`].
//! 6. **The boot order** — roles, per-replica loops, settings, workers.
//! 7. **Serve**, when this role serves HTTP; a worker serves a health listener instead.
//! 8. **Stop on a signal**, so a redeploy does not clip the tail off the usage log.
//!
//! ## One binary, three shapes
//!
//! `WAYPOINT_ROLE` picks the shape and nothing else does: `api` serves HTTP, `worker` runs
//! the five once-only loops behind a liveness listener, and `all` does both. The Codex
//! sign-in callback is not a shape — it is a **second listener on whichever process is
//! told `CODEX_OAUTH_PORT`**, because its state is a row in this schema and the code that
//! reads it lives here.

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;

use wp_api::app;
use wp_api::startup::{boot, compose, BootStep, BootSteps, Config};
use wp_core::LogConfig;

#[tokio::main]
async fn main() -> ExitCode {
    LogConfig::from_env().install();
    let config = Arc::new(Config::from_env());
    tracing::info!(role = config.role.as_str(), port = config.port, "starting wp-api");
    let Some((state, background)) = prepare(&config).await else {
        return ExitCode::FAILURE;
    };
    serve(state, config, background).await
}

/// Everything that must succeed before a single request is answered.
///
/// `None` means a precondition failed and has already been logged. Returning the state
/// instead of exiting here is what lets `serve` be the only place that owns listeners.
async fn prepare(
    config: &Arc<Config>,
) -> Option<(Arc<wp_api::state::AppState>, Option<wp_api::jobs::Background>)> {
    // A missing signing key names the variable and stops. Deliberately not a default: an
    // instance that starts with a guessed secret is an instance whose tokens anyone can
    // mint.
    if let Err(err) = wp_auth::JwtSecret::from_env() {
        tracing::error!("{}", err.message());
        return None;
    }

    let Some(url) = config.database_url.clone() else {
        tracing::error!("set WAYPOINT_DATABASE_URL (or DATABASE_URL) to a postgres:// URL");
        return None;
    };
    let pool = match wp_db::build(&url, &wp_db::PoolSettings::default()) {
        Ok(pool) => pool,
        Err(err) => {
            tracing::error!("the database URL is not usable: {err}");
            return None;
        }
    };

    let state = match compose(config.clone(), pool) {
        Ok(state) => Arc::new(state),
        Err(err) => {
            tracing::error!("the application could not be composed: {err}");
            return None;
        }
    };

    // The order is load-bearing and lives in `startup::boot`.
    let hooks = BootSteps::from_state(&state);
    let report = boot(&hooks, config.role).await;
    if let Some(error) = &report.roles_error {
        // Best effort: a fresh database with no roles still serves, and the next boot
        // retries. Stopping here turns a transient blip into a crash loop.
        tracing::warn!(%error, "the built-in roles were not seeded");
    }
    if !report.steps.contains(&BootStep::BackgroundWork) {
        tracing::info!(
            role = config.role.as_str(),
            "background work is not started in this process"
        );
    }
    tracing::info!(
        settings = report.settings_loaded,
        steps = report.steps.len(),
        "boot complete"
    );
    // The loops are started and their handles are held here, so a signal can stop them.
    Some((state, hooks.take_background()))
}

/// Open the listeners this process is responsible for, and hold them until a signal.
async fn serve(
    state: Arc<wp_api::state::AppState>,
    config: Arc<Config>,
    background: Option<wp_api::jobs::Background>,
) -> ExitCode {
    // A worker has no API, but it does need a liveness answer: a container with no
    // listener cannot be health-checked, and "restart it when it wedges" is the one
    // operation an operator needs from a scheduler.
    if !config.role.serves_http() {
        let Some(background) = background else {
            tracing::warn!("this role starts no background work; nothing to do");
            return ExitCode::SUCCESS;
        };
        return serve_worker(Arc::new(background), config.worker_port).await;
    }

    // One signal stops every listener and every loop.
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = stop_tx.send(true);
    });

    // The Codex sign-in callback, on its own port in this same process. Its state is a
    // row, so two replicas cannot each hold half a sign-in; the port is simply one this
    // process is told to answer on.
    if let Some(port) = config.callback_port {
        serve_callback(&state, port, stop_rx.clone()).await;
    }

    let app = app::router(state.clone());
    let address = SocketAddr::from(([0, 0, 0, 0], config.port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(err) => {
            tracing::error!("could not bind {address}: {err}");
            return ExitCode::FAILURE;
        }
    };
    tracing::info!("listening on http://{address}");

    // A silent stream must not be reaped mid-request: a reasoning model can think for
    // far longer than a default idle timeout, and the TS needed 255 seconds for it.
    axum::serve(listener, app)
        .with_graceful_shutdown(stopped(stop_rx))
        .await
        .unwrap_or_else(|err| {
            tracing::error!("the server stopped with an error: {err}");
        });

    // This process's job on the way out is to stop accepting, stop the timers and say so.
    // The usage and audit queues are drained by whatever else is still running.
    if let Some(background) = background {
        background.stop();
    }
    tracing::info!("shutting down");
    ExitCode::SUCCESS
}

/// Serve a worker's liveness listener until a signal, then stop the loops.
///
/// The body names which loop stopped and the status is **503 when any has**, so Docker
/// restarts the container. A `200 {"status":"degraded"}` would be read as healthy by the
/// healthcheck, which is the one reader that matters.
async fn serve_worker(background: Arc<wp_api::jobs::Background>, port: u16) -> ExitCode {
    let app = axum::Router::new()
        .route("/healthz", axum::routing::get(worker_health))
        .with_state(background.clone());
    let address = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(err) => {
            tracing::error!("could not bind the worker's health port {address}: {err}");
            return ExitCode::FAILURE;
        }
    };
    tracing::info!("the worker's health listener is on http://{address}");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap_or_else(|err| {
            tracing::error!("the worker's health listener stopped with an error: {err}");
        });
    background.stop();
    tracing::info!(loops = background.len(), "the worker stopped");
    ExitCode::SUCCESS
}

/// The worker's `/healthz`: every loop's state, and a status that fails the check.
async fn worker_health(
    axum::extract::State(background): axum::extract::State<Arc<wp_api::jobs::Background>>,
) -> (axum::http::StatusCode, axum::Json<serde_json::Value>) {
    let mut body = background.health();
    body["role"] = serde_json::Value::String("worker".to_owned());
    let status = if body["status"] == "ok" {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    };
    (status, axum::Json(body))
}

/// Serve the Codex sign-in callback on `port`, in the background.
///
/// A bind failure is logged and does **not** stop the process: the API is a hundred
/// endpoints and the callback is one flow. It stays visible where it matters — the
/// dashboard's `callback-status` probe connects to the port, so a missing listener reads
/// as "not listening" rather than as a broken button.
async fn serve_callback(
    state: &Arc<wp_api::state::AppState>,
    port: u16,
    stop_rx: tokio::sync::watch::Receiver<bool>,
) {
    let router = wp_oauth::router(wp_oauth::CallbackState::new(
        wp_oauth::PgSignInStore::new(state.infra.pool.clone()),
    ));
    let address = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(err) => {
            tracing::error!("could not bind the Codex sign-in callback on {address}: {err}");
            return;
        }
    };
    tracing::info!("the Codex sign-in callback listens on http://{address}");
    tokio::spawn(async move {
        let served = axum::serve(listener, router)
            .with_graceful_shutdown(stopped(stop_rx))
            .await;
        if let Err(err) = served {
            tracing::error!("the Codex sign-in callback stopped with an error: {err}");
        }
    });
}

/// Resolve when the shared stop flag is set.
///
/// One `watch` and not two `signal` futures: two listeners each awaiting `ctrl_c` race over
/// which one sees it first, and the second would never be told.
async fn stopped(mut rx: tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.changed().await;
}

/// Wait for `SIGTERM` or `SIGINT`, so `docker compose down` drains rather than kills.
///
/// A container that refuses to stop is worse than a lost row, so the drain deadline
/// lives in the flushing path; here this is only the trigger.
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("a shutdown signal arrived");
}
