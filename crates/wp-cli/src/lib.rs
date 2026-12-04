//! The waypoint command line client.
//!
//! Ported from `apps/cli` (`@waypoint/cli`, Commander + axios + chalk). The command
//! surface is the same five commands, but the behaviour is the dashboard's rather
//! than a thinner copy of it, because three of the TS client's habits were bugs the
//! dashboard had already fixed:
//!
//! - it always sent `stream: false` for `chat`, so a long generation printed
//!   nothing until it finished;
//! - it had no session renewal, so a 24h-old token turned every command into a 401
//!   with no way back;
//! - it printed `err.message` for a 403, which is "Request failed with status code
//!   403" and names neither the missing permission nor the role.
//!
//! | module | owns |
//! |---|---|
//! | [`cli`] | the clap tree; its `///` is `--help` |
//! | [`config`] | `~/.waypoint/config.json`, and the never-log-a-token rule |
//! | [`http`] | `reqwest` + `native-tls` behind a two-method [`http::Transport`] |
//! | [`client`] | the session: bearer, single-flight renewal, one retry |
//! | [`commands`] | the five commands, the response envelope, 403 rendering |
//! | [`output`] | table and `--json` rendering |
//!
//! [`client`] holds no `reqwest` and [`commands`] holds no socket, which is what
//! lets every test here run with no server, no network and, except for one file
//! round trip, no filesystem.
//!
//! Wiring order, and the reason [`run`] is here rather than in `main`: resolve the
//! gateway URL (flag, then stored, then the default), build the transport against
//! it, load the stored session, dispatch.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use std::sync::Arc;

use clap::Parser;

use cli::{Cli, Command};
use config::{CredentialStore, FileStore};
use http::HttpTransport;
use output::Output;

pub mod cli;
pub mod client;
pub mod commands;
pub mod config;
pub mod http;
pub mod output;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-cli";

/// The exit status the process reports.
///
/// Two values, not three: this CLI has no "usage error" of its own, because clap
/// exits with 2 for a malformed command line before [`run`] is reached.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// The command completed.
    Success = 0,
    /// The command failed; the reason was printed to stderr.
    Failure = 1,
}

impl From<Exit> for std::process::ExitCode {
    fn from(exit: Exit) -> Self {
        std::process::ExitCode::from(exit as u8)
    }
}

/// Run one parsed command and report its exit status.
///
/// The error is printed here rather than propagated, because the message is the
/// product: the `✗` prefix matches the TS CLI's output, so a script that greps it
/// keeps working.
pub async fn run(cli: Cli) -> Exit {
    match dispatch(cli).await {
        Ok(()) => Exit::Success,
        Err(err) => {
            eprintln!("✗ {err}");
            Exit::Failure
        }
    }
}

async fn dispatch(cli: Cli) -> anyhow::Result<()> {
    let store = Arc::new(FileStore::from_env());
    let stored = store.load().unwrap_or_default();
    let base_url = config::resolve_api_url(cli.api_url.as_deref(), &stored);
    let transport = Arc::new(HttpTransport::new(base_url.clone())?);
    let client = client::Client::new(base_url, transport, store);
    let out = Output::new(cli.json);

    match cli.command {
        Command::Login(args) => commands::login::run(&client, &args, out).await,
        Command::Providers => commands::providers::run(&client, out).await,
        Command::Accounts => commands::accounts::run(&client, out).await,
        Command::Chat(args) => commands::chat::run(&client, &args, out).await,
        Command::Status => commands::status::run(&client, out).await,
    }
}

/// Parse `argv` without exiting the process, for a test or an embedder.
pub fn parse<I, T>(args: I) -> Result<Cli, clap::Error>
where
    I: IntoIterator<Item = T>,
    T: Into<std::ffi::OsString> + Clone,
{
    Cli::try_parse_from(args)
}
