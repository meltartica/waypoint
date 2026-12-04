//! The process side of the stdio transport: the Windows shim, and the spawner that kills.
//!
//! Split from `mcp/stdio.rs` at the 300-line budget. That file is the **contract** — the
//! registry-gated command, the spawn request, the response matching — and this one is the
//! `tokio::process` implementation of it, which is the part that never runs in a test.
//!
//! `kill_on_drop` is the Rust spelling of the TS `finally { child.kill() }`: the child handle is
//! dropped on success, on error **and on timeout**, so a hung server cannot leak a process past the
//! request that started it.

use crate::mcp::transport::TransportError;

use super::stdio::{RegisteredCommand, SpawnOutcome, SpawnRequest, Spawner};

/// How long a notification gets to be consumed before the process is killed.
///
/// A notification owes no answer, so the only observable is that the server read
/// it. Killing the instant the bytes were written cut `notifications/initialized`
/// short often enough to matter, and waiting the full ceiling would turn every
/// notification into a 30-second call.
const NOTIFICATION_GRACE: std::time::Duration = std::time::Duration::from_millis(250);

/// The program and argument vector to execute, with the Windows shim handled.
///
/// `cmd /C` rather than `sh -c`: the only case that needs a shell is a `.cmd`
/// shim, and `cmd` exists on every Windows host this runs on.
pub fn program_and_args(command: &RegisteredCommand) -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let mut argv = vec!["/C".to_owned(), command.program().to_owned()];
        argv.extend(command.args().iter().cloned());
        ("cmd".to_owned(), argv)
    }
    #[cfg(not(windows))]
    {
        (command.program().to_owned(), command.args().to_vec())
    }
}



/// The real spawner: one child process, one message, killed on drop.
#[derive(Debug, Clone, Copy, Default)]
pub struct TokioSpawner;

impl Spawner for TokioSpawner {
    async fn run(&self, request: &SpawnRequest<'_>) -> Result<SpawnOutcome, TransportError> {
        use tokio::io::AsyncWriteExt as _;
        use tokio::process::Command;

        let (program, args) = program_and_args(request.command);
        let mut command = Command::new(&program);
        command
            .args(&args)
            .envs(request.command.env())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            // The `finally`: dropping the child kills it, which covers the timeout
            // arm, an early error and a normal return alike.
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|err| TransportError::new(format!("could not start {program}: {err}")))?;

        // The handshake opens the session, then the caller's message. Both go out
        // before the first read: a server may answer `initialize` first and the
        // call second, and the transport picks its answer by id either way.
        let mut script = String::new();
        if request.handshake {
            script.push_str(&line_of(&super::transport::initialize_message()));
        }
        script.push_str(&line_of(request.message));

        let mut stdin = child.stdin.take();
        if let Some(pipe) = stdin.as_mut() {
            let _ = pipe.write_all(script.as_bytes()).await;
            let _ = pipe.flush().await;
            // Deliberately **not** shut. Closing stdin tells the server its client
            // is gone, and a server that can only answer after its own I/O (a
            // registry fetch, a child process) reads that EOF first and exits 0
            // with no answer — observed as `exited (code 0)` on a real call.
        }

        let mut reader = tokio::io::BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| TransportError::new("no stdout pipe"))?,
        );
        let stderr_task = child.stderr.take().map(|pipe| {
            tokio::spawn(async move {
                let mut text = String::new();
                let _ = tokio::io::AsyncReadExt::read_to_string(
                    &mut tokio::io::BufReader::new(pipe),
                    &mut text,
                )
                .await;
                text
            })
        });

        let outcome = await_answer(&mut child, &mut reader, request).await;
        // Releasing stdin after the answer, never before: see the note above.
        drop(stdin);
        let _ = child.start_kill();
        let status = child.wait().await.ok();
        let stderr = match stderr_task {
            Some(task) => task.await.unwrap_or_default(),
            None => String::new(),
        };
        Ok(SpawnOutcome {
            stdout: outcome.stdout,
            stderr,
            code: status.and_then(|status| status.code()),
            timed_out: outcome.timed_out,
        })
    }
}

/// What one wait produced, before the process is reaped.
struct Waited {
    stdout: String,
    timed_out: bool,
}

/// Wait for the reply with the requested id, or for the notification grace.
///
/// Split from `run` only for the 80-line function budget, and it is the honest
/// seam: everything here is about *reading*, and everything in `run` is about
/// *starting* and *reaping*.
async fn await_answer(
    child: &mut tokio::process::Child,
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    request: &SpawnRequest<'_>,
) -> Waited {
    let deadline = tokio::time::Instant::now() + request.timeout;
    let mut stdout = String::new();
    let timed_out = match request.message.id.clone().filter(|_| request.wants_response) {
        Some(wanted) => read_until_answered(reader, &mut stdout, &wanted, deadline).await,
        // A notification owes no answer: give the server a moment to consume it
        // rather than killing the process mid-read.
        None => {
            let _ = tokio::time::timeout_at(
                deadline,
                tokio::time::timeout(NOTIFICATION_GRACE, child.wait()),
            )
            .await;
            false
        }
    };
    Waited { stdout, timed_out }
}

/// One JSON-RPC message as a single stdin line.
fn line_of(message: &super::jsonrpc::JsonRpcMessage) -> String {
    format!(
        "{}\n",
        serde_json::to_string(message).unwrap_or_default()
    )
}

/// Read until the answer with `wanted` arrives, stdout closes, or the deadline passes.
///
/// Answers `true` when the deadline was the reason it stopped. Every line is kept,
/// including the handshake's own reply, because the transport re-parses the log
/// and skipping lines here would make two readers disagree about what arrived.
async fn read_until_answered<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    log: &mut String,
    wanted: &serde_json::Value,
    deadline: tokio::time::Instant,
) -> bool {
    use tokio::io::AsyncBufReadExt as _;

    loop {
        let mut raw = Vec::new();
        let read = tokio::time::timeout_at(deadline, reader.read_until(b'\n', &mut raw)).await;
        match read {
            Err(_) => return true,
            Ok(Ok(0)) | Ok(Err(_)) => return false,
            Ok(Ok(_)) => {
                let text = String::from_utf8_lossy(&raw).into_owned();
                log.push_str(&text);
                if answers(&text, wanted) {
                    return false;
                }
            }
        }
    }
}

/// True when this stdout line is the reply to `wanted`.
fn answers(line: &str, wanted: &serde_json::Value) -> bool {
    serde_json::from_str::<super::jsonrpc::JsonRpcMessage>(line.trim())
        .is_ok_and(|parsed| parsed.id.as_ref() == Some(wanted))
}

