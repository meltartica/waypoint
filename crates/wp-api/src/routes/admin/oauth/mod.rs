//! `/oauth` — the two credential-acquisition flows, plus the endpoint that says which one a
//! provider uses.
//!
//! Ported from `apps/api/src/routes/oauth.ts`. Every route answers, and the two that used to be
//! refused for structural reasons now work for a specific reason:
//!
//! - **Codex needs the registered redirect URI** `http://localhost:1455/auth/callback`
//!   (`AGENTS.md` §11 trap 28: the authorize endpoint accepts any `redirect_uri` and then only
//!   completes at the registered one). The `wp-oauth` binary owns that port, and the sign-in is a
//!   row in `codex_sign_ins` rather than an entry in a process-local `Map`, so this router can
//!   *start* a sign-in and *collect* its result without being the process that received the
//!   redirect. That is the whole reason the TypeScript needed a second compose service; the row
//!   removes the need for one, not the need for the listener.
//! - **The Copilot device flow** is a poll loop whose in-progress answers are `200`s carrying an
//!   `error` field (`trap 29`), and the GitHub token is **not** the inference credential. Both
//!   halves are `wp_adapters::oauth`, reached through `state.providers.oauth`.
//!
//! What is deliberately not here: any token exchange of our own. `exchange_code`, `refresh` and
//! `mint_copilot_token` are the adapter's, so there is one spelling of each GitHub/OpenAI request
//! in the workspace.
//!
//! | File | Routes |
//! |---|---|
//! | [`method`] | `GET /:provider/method` |
//! | [`copilot`] | `POST /github_copilot/device`, `POST /github_copilot/poll` |
//! | [`codex`] | `POST /codex/start-callback-server`, `POST /codex/poll-callback`, `GET /codex/callback-status` |
//! | [`import`] | `POST /codex/import` |
//! | [`renew`] | `POST /:provider/renew` |

use std::sync::Arc;

use axum::routing::{get, post};
use axum::Router;

use crate::error::ApiError;
use crate::state::AppState;

mod accounts;
mod codex;
mod copilot;
mod import;
mod method;
mod renew;

/// The `/oauth` subtree.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/oauth/{provider}/method", get(method::method))
        .route("/oauth/{provider}/renew", post(renew::renew))
        .route("/oauth/github_copilot/device", post(copilot::device))
        .route("/oauth/github_copilot/poll", post(copilot::poll))
        .route("/oauth/codex/start-callback-server", post(codex::start))
        .route("/oauth/codex/poll-callback", post(codex::poll))
        .route("/oauth/codex/callback-status", get(codex::status))
        .route("/oauth/codex/import", post(import::import))
}

/// Map an adapter failure onto this surface's envelope.
///
/// Always a **502**. The request here is ours and well formed — the provider id comes from the
/// registry and the code comes from the provider's own redirect — so a 4xx would send the operator
/// to fix a form that is not wrong. The one exception is a missing credential, which is a local
/// gap in the account row rather than an upstream fault, and it is a 409.
///
/// The message carries the adapter's own sentence, which never includes a token: `AdapterError`
/// names the provider and at most the first few hundred bytes of a **refusal** body.
pub(crate) fn upstream_error(err: wp_adapters::AdapterError, what: &str) -> ApiError {
    if matches!(err, wp_adapters::AdapterError::MissingCredential { .. }) {
        return ApiError::new(409, "NO_CREDENTIAL", format!("{what}: {err}"));
    }
    let code = if err.status().is_some() {
        "CREDENTIAL_REFUSED"
    } else {
        "UPSTREAM_ERROR"
    };
    ApiError::new(502, code, format!("{what}: {err}"))
}
