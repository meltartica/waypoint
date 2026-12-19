//! The concrete side of every seam: one thin adapter per trait.
//!
//! The nine crates below this one decide *policy* and take their dependencies as
//! trait objects. This module supplies those objects. Each file is one seam, and
//! each one is deliberately thin: a `wp-db` statement or a `reqwest` call, plus the
//! doc comment explaining what the row means. **No policy lives here** — if a
//! decision needs a rule, the rule is in the crate that owns it and this file only
//! moves bytes.
//!
//! | File | Seam | Backed by |
//! |---|---|---|
//! | [`session_store`] | `wp_auth::SessionStore` | `sessions` |
//! | [`account_store`] | `wp_auth::AccountStore` | `users` |
//! | [`captcha`] | `wp_auth::CaptchaVerifier` | Cap HTTP |
//! | [`oidc`] | transport, state rows, tickets, the sweep | `reqwest` + `oidc_states`, `login_tickets` |
//! | [`setting_store`] | `wp_admin::settings::SettingStore` | `system_settings` |
//! | [`spend_source`] | `wp_admin::budgets::SpendSource` | `requests` |
//! | [`budget`] | the shared three-scope budget evaluator | `budget.instance`, `users` + `requests` |
//! | [`price_cache`] | the `model_prices` snapshot | process memory, 10 s |
//! | [`quota_reader`] | `wp_admin::quota::QuotaReader` | provider usage APIs |
//! | [`row_sink`] | `wp_admin::reqlog::RowSink` | `requests` (the single writer) |
//! | [`catalog_source`] | `wp_admin::pricing::CatalogSource` | models.dev |
//! | [`catalog_cache`] | the built `/v1/models` listing | process memory, 10 s |
//! | [`sandbox_http`], [`search_http`], [`webhook_http`], [`mcp_http`], [`spawner`] | the outbound seams | `reqwest` / `tokio::process` |
//! | [`chat_executor`] | `wp_features::ChatExecutor` | the provider router |
//! | [`tool_runner`] | `wp_features::ToolRunner` | MCP + search + sandbox |
//! | [`clock`], [`env`] | `wp_admin::{Clock, Env}` | the process |
//! | [`routing`] | `AccountPool` and the pool assembly | `accounts` |
//! | [`key_policy`] | `KeySource`, `GrantSource`, `KeyPolicy` | `gateway_keys`, `roles` |
//! | [`audit_sink`] | `AuditSink` | `audit_logs` |
//!
//! ## Why several of these are re-exports rather than new code
//!
//! `wp-features` already ships `ReqwestSandboxHttp`, `ReqwestSearchHttp`,
//! `ReqwestWebhookHttp`, `ReqwestTransportClient` and `TokioSpawner` — production
//! implementations with their own documented failure modes. Re-implementing them
//! here would create a second definition that could drift from the one the crate's
//! tests assert on. What this layer owes is the **construction** (which URL, which
//! timeout, which base) and the naming, which is what those files contain.

pub mod account_store;
pub mod audit_sink;
pub mod captcha;
pub mod budget;
pub mod catalog_cache;
pub mod catalog_source;
pub mod chat_executor;
pub mod clock;
pub mod env;
pub mod health_history;
pub mod key_policy;
pub mod key_store;
pub mod mcp_http;
pub mod role_seed;
pub mod mcp_servers;
pub mod observer;
pub mod oidc;
pub mod page_probe;
pub mod price_cache;
pub mod price_store;
pub mod quota_reader;
pub mod request_log;
pub mod row_queue;
pub mod row_sink;
pub mod routing;
pub mod sandbox_http;
pub mod search_http;
pub mod session_store;
pub mod setting_store;
pub mod spawner;
pub mod spend_source;
pub mod sso;
pub mod tool_runner;
pub mod usage_store;
pub mod webhook_http;

#[cfg(test)]
pub(crate) mod testing;
