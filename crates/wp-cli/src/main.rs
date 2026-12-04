//! The `waypoint` binary: parse, run, map the exit code. Nothing else.
//!
//! Everything testable lives in the library. This file exists so `cargo run` and
//! an installed binary behave identically, and so a future `main` argument (a
//! `--version` fast path, say) has an obvious home.

use clap::Parser;

/// Parse the command line, run the command, and report its status.
///
/// `ExitCode` rather than `std::process::exit`: a bare exit call skips the
/// destructors that flush stdout, and a streamed reply's last line can be lost.
#[tokio::main]
async fn main() -> std::process::ExitCode {
    let cli = wp_cli::cli::Cli::parse();
    wp_cli::run(cli).await.into()
}
