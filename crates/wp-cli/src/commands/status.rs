//! `waypoint status`: is the gateway up?
//!
//! `GET /health` is the public health **page** (`apps/api/src/index.ts`): a
//! database ping, the 90-day history and a timestamp, answered as
//! `{status, version, uptime, timestamp, services}` with **no envelope**, because
//! it is consumed by a browser and by monitoring rather than by the dashboard's
//! authenticated client. So this command parses the body directly instead of
//! going through [`crate::commands::expect_ok`]: treating an envelope-less 200 as
//! a failure would report a healthy gateway as broken.
//!
//! `/healthz` is liveness only and touches no database, so it is deliberately not
//! used here: "the process is up" and "the gateway works" are different questions
//! and the operator asked the second one.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

    use crate::http::HttpRequest;
    use crate::client::Client;
use crate::commands::failure_message;
use crate::output::Output;

/// The public health page, as far as a terminal needs it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    /// `ok` or `degraded`: degraded means the database ping failed.
    pub status: String,
    /// Gateway version from its package manifest.
    #[serde(default)]
    pub version: String,
    /// Seconds since the process started.
    #[serde(default)]
    pub uptime: u64,
    /// When this sample was taken, ISO.
    #[serde(default)]
    pub timestamp: String,
}

/// Run `waypoint status`.
pub async fn run(client: &Client, out: Output) -> Result<()> {
    let response = client
        .send(HttpRequest::get("/health"))
        .await
        .map_err(|err| anyhow!("API is unreachable: {err}"))?;
    if !response.is_success() {
        return Err(anyhow!(
            "{}",
            failure_message(response.status, &response.body, None)
        ));
    }

    let health: Health = serde_json::from_str(&response.body)
        .map_err(|err| anyhow!("the health page changed shape: {err}"))?;

    if out.is_json() {
        println!("{}", out.json_value(&health)?);
        return Ok(());
    }

    let marker = if health.status == "ok" { "✓" } else { "!" };
    println!("{marker} API is {}", health.status);
    if !health.version.is_empty() {
        println!("  Version: {}", health.version);
    }
    println!("  Uptime: {}s", health.uptime);
    println!("  Timestamp: {}", health.timestamp);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
        use crate::http::HttpResponse;
    use crate::client::Client;
    use crate::http::fake::FakeTransport;
    use crate::config::MemoryStore;
    use std::sync::Arc;

    fn client(transport: FakeTransport) -> Client {
        Client::new(
            "http://gw.test".to_owned(),
            Arc::new(transport),
            Arc::new(MemoryStore::new()),
        )
    }

    /// The health page has no `{success, data}` envelope, so the command must
    /// decode it as-is. Running it through the envelope decoder would report a
    /// healthy gateway as "reported success without a payload".
    #[tokio::test]
    async fn the_envelope_less_health_page_is_read_directly() {
        let body = r#"{"status":"ok","version":"0.1.0","uptime":42,"timestamp":"2026-01-01T00:00:00Z",
            "services":{"api":{"status":"ok","history":[]}}}"#;
        let transport =
            FakeTransport::new(move |_| HttpResponse { status: 200, body: body.to_owned() });
        let client = client(transport);

        run(&client, Output::new(false)).await.expect("healthy");
        run(&client, Output::new(true)).await.expect("json mode");
    }

    /// A degraded gateway is still a reachable gateway, and the status word is the
    /// answer: it must survive to the output rather than being flattened to "ok".
    #[tokio::test]
    async fn a_degraded_gateway_is_still_reported_as_reachable() {
        let body = r#"{"status":"degraded","version":"0.1.0","uptime":7,"timestamp":"t"}"#;
        let transport =
            FakeTransport::new(move |_| HttpResponse { status: 200, body: body.to_owned() });
        let client = client(transport);
        run(&client, Output::new(false)).await.expect("degraded is not an error");
    }

    /// A 5xx is a failure with the server's own sentence, not a silent success.
    #[tokio::test]
    async fn a_failing_gateway_is_an_error() {
        let transport = FakeTransport::new(|_| HttpResponse {
            status: 503,
            body: r#"{"success":false,"error":{"code":"CAPTCHA_UNAVAILABLE","message":"The human verification service is not responding."}}"#
                .to_owned(),
        });
        let client = client(transport);
        let error = run(&client, Output::new(false)).await.expect_err("must fail");
        assert!(format!("{error}").contains("human verification"), "{error}");
    }
}
