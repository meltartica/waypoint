//! Public surfaces: the five protocol prefixes, `/auth`, `/account`, `/legal`, `/config`.
//!
//! What makes a route belong here rather than in [`super::admin`]: it is reached with a
//! **gateway key**, with a **dashboard JWT**, or with **no credential at all**. Everything
//! that wants a permission from a role and a dashboard session is admin.
//!
//! ## This file is composition and nothing else
//!
//! One [`mount`], one prefix table a reader navigates by, and no handler. Every handler lives
//! in its own file: a handler that grows is a file that grows past the 300-line budget, and
//! the split then happens on a line boundary instead of a concern.
//!
//! ## The guard is per-prefix, and that is the point
//!
//! | Prefix | Guard |
//! |---|---|
//! | `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1beta/models/*`, `/api/chat`, `/api/generate` | gateway key **or** dashboard JWT |
//! | `/v1/models`, `/v1beta/models`, `/api/version`, `/api/tags`, `/api/ps`, `/api/show` | **none, by design** |
//! | `/v1/gateway-keys`, `/v1/config`, `/config`, `/account` | dashboard JWT |
//! | `/auth` (except `/me`) | none |
//! | `/legal` | none, by design |
//!
//! A key that could rotate keys would make revocation meaningless, and `/account` acts on
//! "my own row" through a session claim a key does not carry. That is why those two need the
//! dashboard guard while the generation surfaces accept both credential kinds.
//!
//! ## Guarding is an extractor, not a layer
//!
//! [`routes::router`](super::router) applies `.with_state(..)` **after** this function
//! returns, so a state-carrying middleware cannot be attached from here — and
//! `axum::middleware::from_fn` extracts from `()`, which `State<Arc<AppState>>` is not. The
//! extractors in [`common::auth`] run after the state is applied, which is the only point in
//! this subtree where the state value exists. They share every decision with
//! `middleware::{auth, protocol_auth}`; see that module's doc comment.
//!
//! ## Route order, restated
//!
//! `AGENTS.md` §11 trap 13 says `/v1/gateway-keys/usage` must be declared before `/:id`.
//! axum's router is a trie that prefers a literal segment over a parameter regardless of
//! declaration order, so the trap cannot recur — but the literal is declared first anyway,
//! and `gateway_keys.rs` proves the behaviour rather than the ordering.

use std::sync::Arc;

use axum::routing::{delete, get, patch, post};
use axum::Router;

use crate::state::AppState;

pub mod account;
pub mod anthropic;
pub mod auth;
pub mod chat;
pub mod common;
pub mod gateway_keys;
pub mod generate;
pub mod legal;
pub mod mcp_gateway;
pub mod models;
pub mod oidc;
pub mod ollama;
pub mod provider_config;
pub mod responses;
pub mod seams;
pub mod gemini;

#[cfg(test)]
mod harness;

/// Attach the public prefixes. Wired into [`super::router`].
pub fn mount(router: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    router
        // ── No credential at all, on purpose ────────────────────────────────────────
        .route("/v1/models", get(models::list))
        .route("/v1beta/models", get(gemini::list_models))
        .route("/legal", get(legal::documents))
        .route("/api/version", get(ollama::version))
        .route("/api/tags", get(ollama::tags))
        .route("/api/ps", get(ollama::ps))
        .route("/api/show", post(ollama::show))
        // The MCP gateway's public endpoint. Possession of the slug is the capability, so
        // it sits with the other credential-free mounts rather than in `admin::mount`
        // (`mcp_gateway`). `/mcp/check-all` is a literal in the admin router, and axum
        // prefers a literal over a parameter, so the dashboard still owns it.
        .route(
            "/mcp/{id}",
            post(mcp_gateway::post_endpoint).get(mcp_gateway::get_endpoint),
        )
        // ── `/auth`: no credential, by definition ───────────────────────────────────
        .route("/auth/setup", get(auth::setup))
        .route("/auth/captcha", get(auth::captcha))
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route("/auth/refresh", post(auth::refresh))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/me", get(auth::me))
        .route("/auth/oidc/config", get(oidc::config))
        .route("/auth/oidc/start", post(oidc::start))
        .route("/auth/oidc/callback", get(oidc::callback))
        .route("/auth/oidc/exchange", post(oidc::exchange))
        // ── The five protocol surfaces: gateway key OR dashboard JWT ───────────────
        .route("/v1/chat/completions", post(chat::completions))
        .route("/v1/messages", post(anthropic::messages))
        .route("/v1/messages/count_tokens", post(anthropic::count_tokens))
        .route("/v1/responses", post(responses::create))
        .route("/v1beta/models/{*rest}", post(gemini::generate))
        .route("/api/chat", post(ollama::chat))
        .route("/api/generate", post(ollama::generate))
        // ── Dashboard JWT only: a key may not manage keys, config or an account ────
        // `/usage` before `/{id}`: a literal must never be read as an id.
        .route("/v1/gateway-keys/usage", get(gateway_keys::usage))
        .route("/v1/gateway-keys", get(gateway_keys::list).post(gateway_keys::create))
        .route("/v1/gateway-keys/{id}", patch(gateway_keys::update).delete(gateway_keys::delete))
        .route("/v1/gateway-keys/{id}/rotate", post(gateway_keys::rotate))
        .route("/v1/gateway-keys/{id}/grace", post(gateway_keys::grace))
        .route("/v1/config", get(provider_config::list).put(provider_config::upsert))
        .route("/v1/config/{provider}", get(provider_config::find).delete(provider_config::delete))
        .route("/config", get(provider_config::list).put(provider_config::upsert))
        .route("/config/{provider}", get(provider_config::find).delete(provider_config::delete))
        .route("/account", get(account::profile).patch(account::update_profile))
        .route("/account/password", post(account::password))
        .route("/account/2fa/setup", post(account::two_factor_setup))
        .route("/account/2fa/enable", post(account::two_factor_enable))
        .route("/account/2fa/disable", post(account::two_factor_disable))
        .route("/account/sessions", get(account::sessions).delete(account::revoke_sessions))
        .route("/account/sessions/{id}", delete(account::revoke_session))
}
