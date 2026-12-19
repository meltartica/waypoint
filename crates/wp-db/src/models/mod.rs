//! One module per model group, one row type per table.
//!
//! The grouping is by concern, not alphabetically, so a change that touches
//! "credentials and pooling" has one obvious place to look and a file cannot quietly
//! become the crate's junk drawer. Thirty models in one `models.rs` is 1200 lines and
//! a merge conflict on every branch; the budgets in
//! `docs/code-conventions.md` §1 exist to stop exactly that.
//!
//! | Group | Tables |
//! |---|---|
//! | identity | `users`, `user_settings`, `sessions`, `roles` |
//! | credentials and pooling | `accounts`, `provider_configs`, `tenants` |
//! | keys and usage | `gateway_keys`, `requests` |
//! | catalogue | `model_prices`, `disabled_models` (and the alias view) |
//! | chat history | `conversations`, `conversation_messages`, `conversation_folders` |
//! | operations | `mcp_servers`, `webhooks`, `scheduled_tasks`, `audit_logs`, `system_settings`, `health_checks`, `oidc_states`, `login_tickets` |
//!
//! Every row type here is a **faithful mirror of the columns**: snake_case field
//! names, camelCase where the schema says so, `JsonColumn` for every JSON column.
//! Mapping onto `wp_types` is a method (`into_domain`) on the three rows whose
//! domain type already exists, so the mapping is tested in one place rather than
//! re-derived by each consumer.

pub mod account;
pub mod audit_log;
pub mod conversation;
pub mod disabled_model;
pub mod folder;
pub mod gateway_key;
pub mod health_check;
pub mod knowledge;
pub mod mcp_server;
pub mod memory;
pub mod message;
pub mod model_alias;
pub mod notification;
pub mod oidc;
pub mod personalization;
pub mod price;
pub mod provider_config;
pub mod quick_answer;
pub mod request;
pub mod role;
pub mod scheduled_task;
pub mod session;
pub mod skill;
pub mod system_setting;
pub mod tenant;
pub mod user;
pub mod webhook;

pub use account::AccountRow;
pub use audit_log::AuditLogRow;
pub use conversation::ConversationRow;
pub use disabled_model::DisabledModelRow;
pub use folder::ConversationFolderRow;
pub use gateway_key::{Budget, BudgetAction, BudgetPeriod, GatewayKeyRow, KeySchedule, RateLimit};
pub use health_check::HealthCheckRow;
pub use knowledge::KnowledgeEntryRow;
pub use mcp_server::McpServerRow;
pub use memory::MemoryRow;
pub use message::ConversationMessageRow;
pub use model_alias::{parse_aliases, ModelAlias, MAX_ALIASES, SETTING_KEY};
pub use notification::NotificationRow;
pub use oidc::{LoginTicketRow, OidcStateRow};
pub use personalization::UserPersonalizationRow;
pub use price::{ModelPriceRow, SYNCED_AT};
pub use provider_config::ProviderConfigRow;
pub use quick_answer::QuickAnswerRow;
pub use request::{RequestRow, RequestStatus, StreamOutcome};
pub use role::RoleRow;
pub use scheduled_task::ScheduledTaskRow;
pub use session::SessionRow;
pub use skill::SkillRow;
pub use system_setting::SystemSettingRow;
pub use tenant::TenantRow;
pub use user::{UserRow, UserSettingsRow};
