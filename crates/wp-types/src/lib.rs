//! Shared vocabulary for the whole gateway: messages, chat request/response,
//! stream events, accounts, permissions.
//!
//! Ported from `packages/types` (TS). It is a **data-only** crate: no tokio, no
//! HTTP, no database. Anything that needs to *do* something with these types
//! lives in a crate that can depend on this one.
//!
//! Three deliberate departures from the TypeScript source, all because Rust lets
//! the type system hold knowledge TS had to keep in a comment:
//!
//! - [`Account::token_expires_at`] and [`Account::session_expires_at`] are
//!   **distinct newtypes** ([`UnixSeconds`] and [`IsoDate`]). In TS they were
//!   loosely typed and rendering both the same way put one 50 years out.
//! - [`Caller`] is separate from [`ChatRequest`]. Transport state and wire fields
//!   were the same object in TS, so the replay path could not persist one without
//!   the other.
//! - [`Permission`] is an enum, so a role write can reject an unknown key before
//!   it reaches the database and a mistyped check is a compile error.
//!
//! Every public item carries a doc comment because `docs/code-conventions.md` §4
//! makes that a build error rather than a review note.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod account;
pub mod caller;
pub mod chat;
pub mod files;
pub mod log;
pub mod message;
pub mod permission_defs;
pub mod permissions;
pub mod provider;
pub mod routing;
pub mod stream;
pub mod usage;

pub use account::{Account, CreateAccountInput, IsoDate, ProviderConfig, UnixSeconds};
pub use caller::{Caller, CallerKind};
pub use chat::{ChatRequest, ChatResponse, FinishReason};
pub use files::{Attachment, AttachmentKind, VisionPlan};
pub use log::{RequestLog, RequestOutcome};
pub use message::{
    content_to_text, has_image_part, ContentPart, Message, MessageContent, MessageRole, ToolCall,
    ToolChoice, ToolChoiceKeyword, ToolDefinition,
};
pub use permission_defs::{definition, PERMISSION_DEFS};
pub use permissions::{
    has_any_permission, has_permission, Permission, PermissionDef, PermissionGroup,
    PermissionGroupId, RoleTemplate, ALL_PERMISSIONS, PERMISSION_GROUPS, ROLE_TEMPLATES, WILDCARD,
};
pub use provider::{ProviderName, UnknownProvider};
pub use routing::{FallbackChain, RoutingStrategy};
pub use stream::{StreamChunk, StreamEvent};
pub use usage::TokenUsage;
