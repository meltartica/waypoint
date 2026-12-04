//! The stdio transport's own tests, split out at the 300-line budget.
//!
//! The transport is one process per request, so every rule here is about what a
//! **spawn** is told: the registry gate, the response match by id, the handshake
//! that has to travel with a call, the notification grace and the 30s ceiling.

#![allow(clippy::unwrap_used)]

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

    /// A spawner that records calls and answers with a fixed outcome.
    #[derive(Clone, Default)]
    struct RecordingSpawner {
        calls: Arc<AtomicUsize>,
        outcome: SpawnOutcome,
        /// One entry per spawn: whether that spawn was told to open with `initialize`.
        flags: Arc<std::sync::Mutex<Vec<bool>>>,
    }

    impl Spawner for RecordingSpawner {
        async fn run(&self, request: &SpawnRequest<'_>) -> Result<SpawnOutcome, TransportError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.flags.lock().unwrap().push(request.handshake);
            Ok(self.outcome.clone())
        }
    }

    fn server_without_command() -> McpServerRecord {
        McpServerRecord {
            id: "m1".into(),
            name: "Files".into(),
            slug: "files".into(),
            transport: crate::mcp::McpTransportKind::Stdio,
            command: None,
            args: Vec::new(),
            env: Default::default(),
            url: None,
            enabled: true,
            invocable: true,
        }
    }

    /// **The invariant.** A command arriving from a request path is rejected
    /// before any spawn: the row has no command, the message's arguments do name
    /// one, and the spawner is never reached.
    #[tokio::test]
    async fn a_command_from_a_request_is_rejected_before_any_spawn() {
        let spawner = RecordingSpawner::default();
        let transport = StdioTransport::new(spawner.clone());
        let message = crate::mcp::call_tool_message(
            "run",
            &serde_json::json!({ "command": "rm -rf /", "shell": true }),
        );

        let error = transport
            .send(&server_without_command(), &message, None)
            .await
            .expect_err("a row with no command cannot be dialled");
        assert!(error.message.contains("has no command configured"), "{error}");
        assert_eq!(
            spawner.calls.load(Ordering::SeqCst),
            0,
            "nothing may be spawned for an unregistered command"
        );
    }

    /// A request whose id has an answer resolves with it, and a notification
    /// resolves on clean exit without waiting for output that will never come.
    #[tokio::test]
    async fn stdio_matches_the_response_by_id_and_a_notification_needs_no_body() {
        let outcome = SpawnOutcome {
            stdout: "banner\n{\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{\"ok\":true}}\n".into(),
            ..SpawnOutcome::default()
        };
        let transport = StdioTransport::new(RecordingSpawner {
            outcome,
            ..RecordingSpawner::default()
        });
        let mut server = server_without_command();
        server.command = Some("node".into());

        let reply = transport
            .send(&server, &JsonRpcMessage::request(9, "initialize", Value::Null), None)
            .await
            .expect("a matching line answers the request");
        assert_eq!(reply.result(), Some(&serde_json::json!({"ok": true})));

        let note = JsonRpcMessage::notification("notifications/initialized", Value::Null);
        let reply = transport.send(&server, &note, None).await.expect("a clean exit");
        assert!(reply.is_accepted() && reply.body.is_none());
    }

    /// **The handshake.** A stdio session must begin with `initialize`, and this
    /// transport is one process per request, so the spawn has to send it itself:
    /// a bare `tools/call` is a session that never started, and a real server's
    /// answer to that is to exit before replying.
    #[tokio::test]
    async fn a_call_is_preceded_by_the_handshake_and_an_initialize_is_not() {
        let spawner = RecordingSpawner::default();
        let transport = StdioTransport::new(spawner.clone());
        let mut server = server_without_command();
        server.command = Some("node".into());

        transport
            .send(&server, &crate::mcp::call_tool_message("run", &serde_json::json!({})), None)
            .await
            .ok();
        transport
            .send(&server, &JsonRpcMessage::request(1, "initialize", Value::Null), None)
            .await
            .ok();
        transport
            .send(
                &server,
                &JsonRpcMessage::notification("notifications/initialized", Value::Null),
                None,
            )
            .await
            .ok();

        let seen = spawner.flags.lock().unwrap().clone();
        assert_eq!(
            seen,
            vec![true, false, true],
            "a call and a notification open with initialize; initialize itself does not"
        );
    }
    /// A timeout is an error the caller can record, not an empty answer: the model
    /// must not be told a hung server returned nothing.
    #[tokio::test]
    async fn a_timeout_is_an_error_and_the_ceiling_is_thirty_seconds() {
        assert_eq!(STDIO_TIMEOUT, Duration::from_secs(30));
        let transport = StdioTransport::new(RecordingSpawner {
            outcome: SpawnOutcome { timed_out: true, ..SpawnOutcome::default() },
            ..RecordingSpawner::default()
        });
        let mut server = server_without_command();
        server.command = Some("node".into());
        let error = transport
            .send(&server, &JsonRpcMessage::request(1, "initialize", Value::Null), None)
            .await
            .expect_err("a timeout is a failure");
        assert!(error.message.contains("timed out"));
    }
