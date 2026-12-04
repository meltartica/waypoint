//! The clap command tree.
//!
//! Ported from `apps/cli/src/index.ts` plus the five `commands/*.ts` files, which
//! each declared one Commander subcommand. The tree is the same shape:
//!
//! ```text
//! waypoint [--json] [--api-url URL] <command>
//!   login      -e/--email -p/--password [--code]
//!   providers
//!   accounts
//!   chat <PROMPT> [-m/--model] [--no-stream]
//!   status
//! ```
//!
//! Two additions over the TypeScript file, both because a CLI that is called from
//! a script needs them: `--json` (rendered by [`crate::output`]) and `--api-url`
//! (the TS version could only be pointed at another gateway through
//! `WAYPOINT_API_URL`, which is awkward for a one-off).
//!
//! **Every `///` here is user-visible help text**, so it is written as copy, not
//! as a note to the next reader, and it carries no em dashes (AGENTS.md §10).
//! [`takes_docs_from_every_subcommand`] fails the build's test run if a
//! subcommand loses its help line, because an undocumented subcommand is the one
//! thing `--help` cannot recover from.

use clap::{Args, Parser, Subcommand};

/// Waypoint LLM gateway command line client.
#[derive(Debug, Parser)]
#[command(
    name = "waypoint",
    version,
    about = "CLI for the Waypoint LLM gateway",
    long_about = None,
    propagate_version = true
)]
pub struct Cli {
    /// Print machine-readable JSON instead of a table, on any command.
    #[arg(long, global = true)]
    pub json: bool,

    /// Gateway base URL. Overrides the stored value. Also read from WAYPOINT_API_URL.
    #[arg(long, global = true, value_name = "URL", env = "WAYPOINT_API_URL")]
    pub api_url: Option<String>,

    /// The command to run.
    #[command(subcommand)]
    pub command: Command,
}

/// Every subcommand of the CLI.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Authenticate with the gateway and store the session locally.
    Login(LoginArgs),
    /// List the LLM providers the gateway knows about.
    Providers,
    /// List the provider accounts in the gateway's credential pool.
    Accounts,
    /// Send a chat request and stream the reply.
    Chat(ChatArgs),
    /// Check that the gateway is reachable and healthy.
    Status,
}

/// Credentials for [`Command::Login`].
#[derive(Debug, Args)]
pub struct LoginArgs {
    /// Email address of the account.
    #[arg(short, long, value_name = "EMAIL")]
    pub email: String,

    /// Password. Prefer WAYPOINT_PASSWORD so it stays out of the shell history.
    #[arg(short, long, value_name = "PASSWORD", env = "WAYPOINT_PASSWORD")]
    pub password: String,

    /// Authenticator or backup code, for an account with two-factor switched on.
    #[arg(long, value_name = "CODE")]
    pub code: Option<String>,
}

/// Arguments for [`Command::Chat`].
#[derive(Debug, Args)]
pub struct ChatArgs {
    /// The prompt to send.
    #[arg(value_name = "PROMPT")]
    pub prompt: String,

    /// Model id or alias to ask for.
    #[arg(short, long, value_name = "MODEL", default_value = "gpt-4o")]
    pub model: String,

    /// Ask for one complete response and print the whole answer, instead of streaming.
    #[arg(long)]
    pub no_stream: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    /// The tree itself must be structurally valid: duplicate flags, a missing
    /// value name or a bad group are all runtime panics on `--help` otherwise,
    /// and `--help` is the one command every user runs first.
    #[test]
    fn the_tree_is_structurally_valid() {
        Cli::command().debug_assert();
    }

    /// `--json` is declared on the root with `global = true`, so it must be
    /// accepted on *every* subcommand, including the ones that take no other
    /// flags. A flag that only works before the subcommand is the classic way a
    /// "works everywhere" promise breaks for one command.
    #[test]
    fn json_is_accepted_after_every_subcommand() {
        for argv in [
            vec!["waypoint", "providers", "--json"],
            vec!["waypoint", "accounts", "--json"],
            vec!["waypoint", "status", "--json"],
            vec!["waypoint", "chat", "hi", "--json"],
            vec!["waypoint", "login", "-e", "a@b.c", "-p", "x", "--json"],
        ] {
            let cli = Cli::try_parse_from(argv.clone()).expect("global --json must parse");
            assert!(cli.json, "{argv:?} did not set json");
        }
    }

    /// Commander's `.option("-m, --model", ..., "gpt-4o")` default carried over:
    /// a parity break here changes which model a scripted call runs on.
    #[test]
    fn chat_keeps_the_ts_model_default() {
        let cli = Cli::try_parse_from(["waypoint", "chat", "hello"]).unwrap();
        let Command::Chat(args) = cli.command else {
            panic!("expected chat");
        };
        assert_eq!(args.model, "gpt-4o");
        assert_eq!(args.prompt, "hello");
        assert!(!args.no_stream, "streaming is the default");
    }

    /// Every subcommand's `///` line must survive into `--help`; clap renders
    /// `about` from it, and a subcommand without one lists as a bare name.
    #[test]
    fn takes_docs_from_every_subcommand() {
        let command = Cli::command();
        for sub in command.get_subcommands() {
            let about = sub.get_about().map(|a| a.to_string()).unwrap_or_default();
            assert!(!about.trim().is_empty(), "{} has no /// docs", sub.get_name());
        }
    }
}
