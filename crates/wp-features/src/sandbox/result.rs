//! One run's outcome, and how it reads to the model.
//!
//! Split from `sandbox/mod.rs` at the 300-line budget: that file runs the script, this one is the
//! shape of the answer. `ok` is **not** "exit code zero": it is `returncode == 0 and not killed`,
//! so a run killed at the deadline reports `exit_code: null` **and** an error, which is
//! distinguishable from a script that exited 137 under a memory limit. Collapsing the two would
//! leave the model unable to tell "your loop was too slow" from "your script used too much
//! memory", and those need different corrections.

use serde::{Deserialize, Serialize};

use crate::sandbox::{
    body_fits, clamp_timeout, code_too_large, truncate_output, SandboxClient, SandboxHttp,
    MAX_BODY_BYTES, MAX_CODE_BYTES,
};

/// One run's outcome, in the container's wire shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonRunResult {
    /// `exit_code == 0` and the run was not killed at the deadline.
    pub ok: bool,
    /// `None` when a signal took the process, including the deadline kill.
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// Captured stdout, already truncated.
    #[serde(default)]
    pub stdout: String,
    /// Captured stderr, already truncated.
    #[serde(default)]
    pub stderr: String,
    /// Wall time the container measured.
    #[serde(default)]
    pub duration_ms: u64,
    /// Whether either stream was cut at [`MAX_OUTPUT_BYTES`].
    #[serde(default)]
    pub truncated: bool,
    /// Why the run did not happen or did not finish, when it did not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl PythonRunResult {
    /// A run that never started, with a reason the model can read.
    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            duration_ms: 0,
            truncated: false,
            error: Some(error.into()),
        }
    }
}

/// Run one script. Never fails: every outcome is a result the model can read.
pub async fn run_python<H: SandboxHttp>(
    client: &SandboxClient<H>,
    code: &str,
    timeout_ms: Option<u64>,
) -> PythonRunResult {
    if code_too_large(code) {
        return PythonRunResult::failed(format!(
            "the script is {} bytes; the limit is {MAX_CODE_BYTES}",
            code.len()
        ));
    }
    let request = serde_json::json!({ "code": code, "timeoutMs": clamp_timeout(timeout_ms) });
    let body = request.to_string();
    if !body_fits(&body) {
        return PythonRunResult::failed(format!(
            "the request body is {} bytes; the limit is {MAX_BODY_BYTES}",
            body.len()
        ));
    }

    match client.post(&body).await {
        Ok(reply) if reply.is_ok() => finish(parse_body(&reply.body)),
        Ok(reply) => PythonRunResult::failed(format!(
            "sandbox rejected the run (HTTP {})",
            reply.status
        )),
        // `SandboxFault` already carries a sentence, so the tool text and the log
        // cannot disagree about what happened.
        Err(fault) => PythonRunResult::failed(fault.to_string()),
    }
}

/// Parse the container's answer, or explain that it was unreadable.
fn parse_body(body: &str) -> PythonRunResult {
    serde_json::from_str::<PythonRunResult>(body).unwrap_or_else(|_| {
        PythonRunResult::failed("the sandbox returned an unreadable answer")
    })
}

/// Cap both streams and keep the container's own truncation flag.
fn finish(mut result: PythonRunResult) -> PythonRunResult {
    let (stdout, cut_stdout) = truncate_output(&result.stdout);
    let (stderr, cut_stderr) = truncate_output(&result.stderr);
    result.stdout = stdout;
    result.stderr = stderr;
    result.truncated |= cut_stdout || cut_stderr;
    result
}

/// Render one result as the tool text the model reads.
///
/// Structured rather than flat stdout so a failed run is legible: the model needs the
/// exit status and stderr to correct its code on the next attempt, and
/// `stdout: (empty)` beats an empty string, which reads as a runner fault.
pub fn python_result_to_tool_text(result: &PythonRunResult) -> String {
    let status = if result.ok {
        format!("exited 0 in {}ms", result.duration_ms)
    } else if let Some(error) = &result.error {
        format!("failed: {error}")
    } else {
        format!(
            "exited with code {} after {}ms",
            result
                .exit_code
                .map_or_else(|| "signal".to_owned(), |code| code.to_string()),
            result.duration_ms
        )
    };
    let mut parts = vec![format!("The script {status}.")];
    parts.push(if result.stdout.trim().is_empty() {
        "stdout: (empty)".to_owned()
    } else {
        format!("stdout:\n{}", result.stdout)
    });
    if !result.stderr.trim().is_empty() {
        parts.push(format!("stderr:\n{}", result.stderr));
    }
    if result.truncated {
        parts.push("(output was truncated)".to_owned());
    }
    parts.join("\n\n")
}
