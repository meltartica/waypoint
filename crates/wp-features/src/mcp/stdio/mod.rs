//! stdio transport: spawn a registered command, speak newline-delimited JSON,
//! and kill it whatever happens.
//!
//! **This path executes a local process with the API's own privileges.** Every
//! rule below exists because of that sentence:
//!
//! - **Only a DB-registered command is ever run.** [`RegisteredCommand`] has one
//!   constructor, [`RegisteredCommand::from_record`], which reads nothing but the
//!   row. There is deliberately no `from_request`, no `with_program`, and no field
//!   a caller can assign: a tool *argument* named `command` is data the model wrote,
//!   and running it would be turning a prompt into an exec. A test builds a request
//!   carrying exactly that argument and asserts the spawner is never reached.
//! - **Every spawn is killed, and the ceiling is 30 seconds.** [`TokioSpawner`] relies
//!   on `kill_on_drop`, which is the Rust spelling of the TS `finally { child.kill() }`:
//!   the child handle is dropped on success, on error **and on timeout**, so a hung
//!   server cannot leak a process past the request that started it.
//! - **A notification resolves on exit.** There is no id to match, so a clean exit is
//!   the answer. Waiting for output that will never arrive is how a notification
//!   becomes a 30-second stall on every call.
//!
//! ## Windows and shell shims
//!
//! `npx` and `npm` are `.cmd` shims on Windows; a direct spawn fails with `ENOENT`
//! while the same command works in a terminal. The TS used `shell: true` for this,
//! and `mcp::process::program_and_args` reproduces exactly that on Windows only — a permanent
//! shell on Unix would re-interpret arguments the operator registered literally.

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;

use crate::mcp::jsonrpc::JsonRpcMessage;
use crate::mcp::transport::{
    McpServerRecord, Transport, TransportError, TransportReply,
};

/// Hard ceiling on one spawn. A hung server must not pin a request forever.
pub const STDIO_TIMEOUT: Duration = Duration::from_secs(30);

/// A command that came from `mcp_servers`, and from nowhere else.
///
/// The fields are private and the only constructor takes a record, so a caller
/// holding a [`RegisteredCommand`] has already proved the operator registered it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredCommand {
    program: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
}

impl RegisteredCommand {
    /// Read the command out of a registered row.
    ///
    /// `Err` when the row carries no command at all — that is the whole check, and
    /// it happens **before** anything is spawned.
    pub fn from_record(server: &McpServerRecord) -> Result<Self, TransportError> {
        let Some(program) = server.command.as_deref().map(str::trim) else {
            return Err(TransportError::unusable(server, "command"));
        };
        if program.is_empty() {
            return Err(TransportError::unusable(server, "command"));
        }
        Ok(Self {
            program: program.to_owned(),
            args: server.args.clone(),
            env: server.env.clone(),
        })
    }

    /// The executable, as registered.
    pub fn program(&self) -> &str {
        &self.program
    }

    /// The arguments, as registered. Never interpreted by a shell on Unix.
    pub fn args(&self) -> &[String] {
        &self.args
    }

    /// Extra environment for the child, layered over the process environment.
    pub fn env(&self) -> &BTreeMap<String, String> {
        &self.env
    }
}

/// One spawn's inputs, bundled so a spawner takes one argument.
#[derive(Debug)]
pub struct SpawnRequest<'a> {
    /// The registered command.
    pub command: &'a RegisteredCommand,
    /// The message to write to stdin, as one JSON line.
    pub message: &'a JsonRpcMessage,
    /// Whether an answer is expected. A notification resolves on clean exit.
    pub wants_response: bool,
    /// Whether this spawn must open with `initialize` before the message.
    ///
    /// The spec makes `initialize` the first message of a session, and a server
    /// is free to drop a client that skips it. A stdio transport here is one
    /// process per request, so the only place a handshake can live is inside the
    /// spawn: a bare `tools/call` is a session that never started, and the
    /// server's own answer is to exit before replying.
    pub handshake: bool,
    /// The ceiling this spawn must respect.
    pub timeout: Duration,
}

/// What one spawn produced.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SpawnOutcome {
    /// Everything the process wrote to stdout.
    pub stdout: String,
    /// Everything it wrote to stderr, for the error message.
    pub stderr: String,
    /// Exit code, or `None` when a signal took it.
    pub code: Option<i32>,
    /// True when the ceiling was reached and the process was killed.
    pub timed_out: bool,
}

/// Runs a registered command. The seam that keeps this module testable offline.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait Spawner {
    /// Execute one message against one registered command.
    async fn run(&self, request: &SpawnRequest<'_>) -> Result<SpawnOutcome, TransportError>;
}

/// The stdio transport over a [`Spawner`].
#[derive(Debug, Clone, Copy, Default)]
pub struct StdioTransport<S: Spawner> {
    spawner: S,
}

impl<S: Spawner> StdioTransport<S> {
    /// Build one over a spawner.
    pub const fn new(spawner: S) -> Self {
        Self { spawner }
    }

    /// The spawner, so a test can inspect what it recorded.
    pub const fn spawner(&self) -> &S {
        &self.spawner
    }
}

impl<S: Spawner> Transport for StdioTransport<S> {
    async fn send(
        &self,
        server: &McpServerRecord,
        message: &JsonRpcMessage,
        _session_id: Option<&str>,
    ) -> Result<TransportReply, TransportError> {
        // Before any spawn: no registered command means no process, whatever the
        // request body asked for.
        let command = RegisteredCommand::from_record(server)?;
        let request = SpawnRequest {
            command: &command,
            message,
            wants_response: message.wants_response(),
            handshake: needs_handshake(message),
            timeout: STDIO_TIMEOUT,
        };
        let outcome = self.spawner.run(&request).await?;

        if outcome.timed_out {
            return Err(TransportError::new(format!(
                "MCP server \"{}\" timed out",
                server.name
            )));
        }
        if !message.wants_response() {
            // No id, so no reply is due; a clean exit is the answer.
            return Ok(TransportReply::accepted(None));
        }
        if let Some(response) = find_response(&outcome.stdout, message.id.as_ref()) {
            return Ok(TransportReply::body(response));
        }
        Err(TransportError::new(format!(
            "MCP server \"{}\" exited (code {}){}",
            server.name,
            outcome
                .code
                .map_or_else(|| "signal".to_owned(), |c| c.to_string()),
            short_stderr(&outcome.stderr)
        )))
    }
}

/// The first line of `stdout` that parses as JSON-RPC with the id we asked for.
///
/// Lines that do not parse are skipped rather than fatal: a server may print a
/// banner, and a chunk boundary may leave a half line the loop cannot use yet.
pub fn find_response(stdout: &str, wanted: Option<&Value>) -> Option<JsonRpcMessage> {
    let wanted = wanted?;
    stdout.lines().find_map(|line| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let parsed: JsonRpcMessage = serde_json::from_str(trimmed).ok()?;
        (parsed.id.as_ref() == Some(wanted)).then_some(parsed)
    })
}

/// The method that opens every session.
const INITIALIZE: &str = "initialize";

/// True when this message must be preceded by `initialize` in the same process.
///
/// `initialize` is not preceded by another one, and neither is its own
/// `notifications/initialized` follow-up when it arrives as the first message:
/// the handshake is defined by the method, not by "is this the first call".
fn needs_handshake(message: &JsonRpcMessage) -> bool {
    message.method.as_deref() != Some(INITIALIZE)
}

/// `: <stderr>`, truncated, or nothing at all when stderr was empty.
fn short_stderr(stderr: &str) -> String {
    let trimmed = stderr.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let capped: String = trimmed.chars().take(300).collect();
    format!(": {capped}")
}

#[cfg(test)]
mod tests;
