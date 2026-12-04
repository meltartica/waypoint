//! The python sandbox: model-authored scripts, run in a dedicated container.
//!
//! Ported from `services/python-sandbox.ts`. This module is the gateway's **client**
//! for the container; the containment itself lives in `docker/sandbox-python/`
//! (read-only rootfs, tmpfs workdir, every capability dropped, an internal-only
//! network, per-run rlimits and a `SIGKILL` of the process group at the deadline).
//! Nothing here relaxes any of that. The only knobs this side turns are the deadline
//! and how much output comes back.
//!
//! ## It rides the tool loop exactly like search
//!
//! A gateway-owned built-in: the request must ask for it (`python: true`), the route
//! needs **no** `mcp.invoke` — the container is the boundary, not a role check — and
//! `partition_tool_calls` keeps its calls away from the caller's client. That last
//! part is what prevents the swallowed-call failure mode, where the model asks for a
//! tool nobody runs and answers confidently from an error string.
//!
//! ## A sandbox that is down is a tool RESULT, never a failed turn
//!
//! A toggle that quietly broke every turn when its container was missing would make
//! chat brittle for everyone because one feature is offline. Search made the same
//! choice: report the absence, let the model say so. So [`run_python`] has no error
//! arm at all — every outcome is a [`PythonRunResult`] whose `error` explains what
//! happened.
//!
//! ## `ok` is not "exit code zero"
//!
//! `ok = returncode == 0 and not killed`. A run killed at the deadline reports
//! `exit_code: null` **and** an error, which is distinguishable from a script that
//! exited 137 under a memory limit. Collapsing the two would leave the model unable
//! to tell "your loop was too slow" from "your script used too much memory", and
//! those need different corrections.

use wp_types::ToolDefinition;

pub mod client;
pub mod limits;
pub mod result;

pub use result::{python_result_to_tool_text, run_python, PythonRunResult};
pub use client::{ReqwestSandboxHttp, SandboxClient, SandboxFault, SandboxHttp, SandboxReply};
pub use limits::{
    body_fits, clamp_timeout, code_too_large, truncate_output, DEFAULT_TIMEOUT_MS,
    FETCH_TIMEOUT_MS, MAX_BODY_BYTES, MAX_CODE_BYTES, MAX_OUTPUT_BYTES, MAX_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
};

/// The name the model calls.
pub const PYTHON_TOOL_NAME: &str = "python";

/// The tool definition advertised to the model when python is on.
///
/// The description is not marketing: it is the only place the model learns that
/// there is no network, no persistence and no third-party package, which is what
/// stops a wasted round of `import requests`.
pub fn python_tool() -> ToolDefinition {
    ToolDefinition {
        name: PYTHON_TOOL_NAME.to_owned(),
        description: Some(
            "Execute a short Python 3 script and see its output. Standard library \
             only: no numpy, pandas, requests or any pip package. The script has no \
             network access, no file persistence between runs, and must finish within \
             30 seconds. Use it for arithmetic, data reshaping, parsing text or JSON, \
             and small computations you would otherwise risk getting wrong by hand. \
             Print results with print(); the value of stdout is what comes back."
                .to_owned(),
        ),
        parameters: Some(serde_json::json!({
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": "The Python source to run. Use print() to produce output.",
                },
                "timeoutMs": {
                    "type": "number",
                    "description": "Optional wall-clock budget in milliseconds, 500 to 30000. Default 10000.",
                },
            },
            "required": ["code"],
        })),
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::client::CannedSandbox;
    use std::sync::Mutex;

    /// **The invariant, half one.** A down sandbox answers the model with a tool
    /// RESULT, never a failed turn: no error escapes, and the text says what happened.
    #[tokio::test]
    async fn a_down_sandbox_is_a_tool_result_not_a_failed_turn() {
        let client = SandboxClient::new(
            Some("http://sandbox-python:3988".into()),
            CannedSandbox { answer: Err(SandboxFault::Unreachable) },
        );
        let result = run_python(&client, "print(1)", None).await;
        assert!(!result.ok);
        assert_eq!(
            result.error.as_deref(),
            Some("the python sandbox container is unreachable")
        );
        let text = python_result_to_tool_text(&result);
        assert!(text.contains("failed: the python sandbox container is unreachable"), "{text}");
        assert!(text.contains("stdout: (empty)"));
    }

    /// **The invariant, half two.** An unconfigured instance and a container that
    /// answers 500 are both results, with distinct sentences.
    #[tokio::test]
    async fn an_unconfigured_or_erroring_sandbox_is_also_a_result() {
        let unconfigured = SandboxClient::new(
            None,
            CannedSandbox { answer: Err(SandboxFault::Unreachable) },
        );
        let result = run_python(&unconfigured, "print(1)", None).await;
        assert_eq!(
            result.error.as_deref(),
            Some("the python sandbox is not configured on this instance")
        );

        let erroring = SandboxClient::new(
            Some("http://sandbox-python:3988".into()),
            CannedSandbox { answer: Ok(SandboxReply { status: 500, body: "boom".into() }) },
        );
        let result = run_python(&erroring, "print(1)", None).await;
        assert_eq!(
            result.error.as_deref(),
            Some("sandbox rejected the run (HTTP 500)")
        );
    }

    /// The clamped budget is what travels: a model asking for an hour gets 30 s.
    #[tokio::test]
    async fn the_timeout_is_clamped_before_it_is_sent() {
        #[derive(Clone, Default)]
        struct Capturing {
            seen: std::sync::Arc<Mutex<String>>,
        }
        impl SandboxHttp for Capturing {
            async fn post(
                &self,
                _url: &str,
                body: &str,
                _timeout_ms: u64,
            ) -> Result<SandboxReply, SandboxFault> {
                *self.seen.lock().unwrap() = body.to_owned();
                Ok(SandboxReply {
                    status: 200,
                    body: r#"{"ok":true,"exitCode":0,"stdout":"1\n","stderr":"","durationMs":4,"truncated":false}"#
                        .into(),
                })
            }
        }
        let transport = Capturing::default();
        let probe = transport.clone();
        let client = SandboxClient::new(Some("http://sandbox-python:3988".into()), transport);
        let result = run_python(&client, "print(1)", Some(3_600_000)).await;
        assert!(result.ok);
        assert_eq!(result.stdout, "1\n");
        let sent: serde_json::Value =
            serde_json::from_str(&probe.seen.lock().unwrap()).expect("a JSON body");
        assert_eq!(sent["timeoutMs"], serde_json::json!(30_000));
        assert_eq!(sent["code"], serde_json::json!("print(1)"));
    }

    /// A script over the limit is refused without a request, and the text says the
    /// sizes so the model can shorten it.
    #[tokio::test]
    async fn an_oversized_script_is_refused_before_the_request() {
        let client = SandboxClient::new(
            Some("http://sandbox-python:3988".into()),
            CannedSandbox {
                answer: Err(SandboxFault::Unreachable),
            },
        );
        let result = run_python(&client, &"x".repeat(MAX_CODE_BYTES + 1), None).await;
        assert!(!result.ok);
        let error = result.error.unwrap();
        assert!(error.contains("131072"), "{error}");
    }

    /// A river of output is capped per stream and the text says it was truncated.
    #[tokio::test]
    async fn a_runaway_print_is_truncated_and_reported() {
        let client = SandboxClient::new(
            Some("http://sandbox-python:3988".into()),
            CannedSandbox {
                answer: Ok(SandboxReply {
                    status: 200,
                    body: serde_json::json!({
                        "ok": true,
                        "exitCode": 0,
                        "stdout": "z".repeat(MAX_OUTPUT_BYTES + 100),
                        "stderr": "",
                        "durationMs": 12,
                        "truncated": false,
                    })
                    .to_string(),
                }),
            },
        );
        let result = run_python(&client, "print('z'*20000)", None).await;
        assert!(result.truncated);
        assert_eq!(result.stdout.len(), MAX_OUTPUT_BYTES);
        assert!(python_result_to_tool_text(&result).contains("(output was truncated)"));
    }
}
