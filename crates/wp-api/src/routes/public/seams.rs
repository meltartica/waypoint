//! The seams these surfaces need, and the one place they are chosen.
//!
//! ## Why this module exists at all
//!
//! `AppState` gives a handler a trait object for everything the **middleware stack** needs —
//! keys, grants, sessions-by-id, settings, the account pool. It gives nothing for the things
//! a *person* does to their own row: count users, create the first one, list a session,
//! rotate a key, save a legal document. Those are writes, they were Prisma calls in
//! TypeScript, and `wp-db` deliberately carries no generic CRUD layer.
//!
//! So the operations these routes need are declared here as traits, implemented once over the
//! pool in [`pg`], with a stub beside it for tests. The routes take them from the **request
//! extensions** rather than from `AppState`, because `routes/public/**` may not change
//! `state.rs`; [`super::public_seams`] is the function that puts the production value there.
//!
//! ## Owned arguments, deliberately
//!
//! Every method takes owned values and returns a future tied only to `&self`. A borrowed
//! argument would need a lifetime tying the caller's temporary to the future, and the two
//! extra allocations per database round trip are not measurable beside the round trip
//! itself.
//!
//! ## Extensions, not a global
//!
//! The attach step inserts only when nothing is there, so a test wraps the router in one
//! outer layer that supplies stubs and the production path is untouched. That is the same
//! mechanism `crate::middleware::audit` uses for its actor.

pub mod pg;

use std::sync::Arc;

use futures::future::BoxFuture;
use serde_json::Value;
use wp_features::person::PersonContext;

/// One row of the users table, as the account page shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserView {
    /// Row id.
    pub id: String,
    /// Login address.
    pub email: String,
    /// Display name.
    pub name: Option<String>,
    /// The role's name, or `viewer` when the row has no role.
    pub role: String,
    /// ISO timestamp.
    pub created_at: String,
    /// The stored digest, or the `sso:<random>` placeholder.
    pub password_hash: String,
    /// Whether a code is required to sign in.
    pub two_factor_enabled: bool,
    /// Whether a secret is stored, which is not the same as enabled.
    pub two_factor_has_secret: bool,
    /// The recovery codes still unused.
    pub two_factor_backup_codes: Vec<String>,
    /// TOTP shared secret, base32. Read only by the account page's own setup/disable path:
    /// proving a code needs it, and nothing else does.
    pub two_factor_secret: Option<String>,
}

/// A new user.
#[derive(Debug, Clone)]
pub struct NewUser {
    /// Login address.
    pub email: String,
    /// The digest — never the plaintext.
    pub password_hash: String,
    /// Display name.
    pub name: Option<String>,
}

/// One session row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionView {
    /// Row id.
    pub id: String,
    /// The browser's user agent, as sent.
    pub user_agent: Option<String>,
    /// The client address.
    pub ip: Option<String>,
    /// ISO timestamp.
    pub created_at: String,
    /// ISO timestamp, when it has been used.
    pub last_used_at: Option<String>,
    /// ISO timestamp, when it was revoked.
    pub revoked_at: Option<String>,
}

/// The user-table operations these routes need.
pub trait Users: Send + Sync {
    /// How many users exist. `None` when the read failed, which is **not** zero: a
    /// registration must not be authorized by a database outage.
    fn count(&self) -> BoxFuture<'_, Option<i64>>;

    /// One user by id.
    fn find(&self, user_id: String) -> BoxFuture<'_, Option<UserView>>;

    /// The id of the user holding `email`, for the login path and the "taken" check.
    fn id_for_email(&self, email: String) -> BoxFuture<'_, Option<String>>;

    /// Create a user, returning its id. The error is the database's message, already
    /// value-free.
    fn create(&self, new: NewUser) -> BoxFuture<'_, Result<String, String>>;

    /// Change the display name and/or the address. `Err("EMAIL_TAKEN")` when it is taken.
    fn update_profile(
        &self,
        user_id: String,
        name: Option<String>,
        email: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>>;

    /// Replace the password digest.
    fn set_password(&self, user_id: String, password_hash: String) -> BoxFuture<'_, bool>;

    /// Write the second-factor columns. `None` clears them, which is what disabling does.
    fn set_two_factor(
        &self,
        user_id: String,
        enabled: bool,
        secret: Option<String>,
        backup_codes: Option<Vec<String>>,
    ) -> BoxFuture<'_, bool>;
}

/// The session-table operations these routes need.
pub trait Sessions: Send + Sync {
    /// The newest `limit` rows for one user, revoked ones included (the page shows them).
    fn list(&self, user_id: String, limit: i64) -> BoxFuture<'_, Vec<SessionView>>;

    /// Revoke one row, guarded on `(id, user_id, revoked_at IS NULL)` so an id from somebody
    /// else's token cannot revoke theirs.
    fn revoke(&self, user_id: String, session_id: String) -> BoxFuture<'_, bool>;

    /// Revoke every live row for `user_id` except `keep`. How many were revoked.
    fn revoke_all_except(&self, user_id: String, keep: Option<String>) -> BoxFuture<'_, i64>;

    /// Open one row and return its id.
    fn open(
        &self,
        user_id: String,
        user_agent: Option<String>,
        ip: Option<String>,
    ) -> BoxFuture<'_, Option<String>>;
}

/// The `gateway_keys` operations. Rows are [`Value`]s because the API returns them verbatim
/// and a fifteen-field struct would exist only to be serialised back.
pub trait Keys: Send + Sync {
    /// Every key belonging to one user, newest first.
    fn list(&self, user_id: String) -> BoxFuture<'_, Vec<Value>>;

    /// One key by id, scoped to its owner.
    fn find(&self, user_id: String, id: String) -> BoxFuture<'_, Option<Value>>;

    /// Insert, and return the stored row.
    fn create(&self, user_id: String, row: Value) -> BoxFuture<'_, Option<Value>>;

    /// Apply `patch` and return the stored row.
    fn update(&self, user_id: String, id: String, patch: Value) -> BoxFuture<'_, Option<Value>>;

    /// Delete, answering whether a row was there.
    fn delete(&self, user_id: String, id: String) -> BoxFuture<'_, bool>;

    /// Rotation: the new digest becomes current and the outgoing one becomes `previous` with
    /// an absolute expiry. One statement, so no window exists where both are dead.
    fn rotate(
        &self,
        user_id: String,
        id: String,
        next: Value,
        grace_ms: i64,
    ) -> BoxFuture<'_, Option<Value>>;

    /// Move or clear the grace window on the outgoing digest.
    fn grace(
        &self,
        user_id: String,
        id: String,
        expires_at: Option<String>,
    ) -> BoxFuture<'_, Option<Value>>;
}

/// The `provider_configs` operations, one caller's overrides.
pub trait Configs: Send + Sync {
    /// Every override for one user.
    fn list(&self, user_id: String) -> BoxFuture<'_, Vec<Value>>;

    /// One provider's override, or `None`.
    fn find(&self, user_id: String, provider: String) -> BoxFuture<'_, Option<Value>>;

    /// Upsert and return the stored row.
    fn upsert(
        &self,
        user_id: String,
        provider: String,
        fields: Value,
    ) -> BoxFuture<'_, Option<Value>>;

    /// Delete every row for `(user, provider)`, answering whether one was there.
    fn delete(&self, user_id: String, provider: String) -> BoxFuture<'_, bool>;
}

/// Reads and writes of `system_settings`, for the two blobs that are deliberately **not**
/// registry settings (`legal.documents` and `model.aliases`).
pub trait Settings: Send + Sync {
    /// Every stored row, or `None` when the read failed.
    ///
    /// `None` and `Some(empty)` are different answers: an empty map is a fresh install (show
    /// the template), a failure is an outage (also show the template, but say so in the log).
    fn rows(&self) -> BoxFuture<'_, Option<std::collections::BTreeMap<String, Value>>>;

    /// Write every pair, all-or-nothing.
    fn write(&self, pairs: Vec<(String, Value)>) -> BoxFuture<'_, bool>;
}

/// The caller's person-shaped context, assembled from their own rows.
pub trait People: Send + Sync {
    /// The context, or the empty one when a read failed — a failed read means OFF, never
    /// stale personal text fed to a model as instructions.
    ///
    /// `personalize == Some(false)` needs **skills only**: the assembler suppresses the
    /// person blocks and quick answers, while skills still apply. `None` and `Some(true)`
    /// load the full context.
    fn context(
        &self,
        user_id: String,
        personalize: Option<bool>,
    ) -> BoxFuture<'_, PersonContext>;
}

/// Everything a public handler may need from storage.
pub struct Seams {
    /// `users`.
    pub users: Arc<dyn Users>,
    /// `sessions`.
    pub sessions: Arc<dyn Sessions>,
    /// `gateway_keys`.
    pub keys: Arc<dyn Keys>,
    /// `provider_configs`.
    pub configs: Arc<dyn Configs>,
    /// `system_settings`.
    pub settings: Arc<dyn Settings>,
    /// The person-shaped rows.
    pub people: Arc<dyn People>,
}

impl Seams {
    /// The production seams, over the process pool.
    pub fn production(pool: sqlx::PgPool) -> Arc<Self> {
        Arc::new(Self {
            users: Arc::new(pg::PgUsers::new(pool.clone())),
            sessions: Arc::new(pg::PgSessions::new(pool.clone())),
            keys: Arc::new(pg::PgKeys::new(pool.clone())),
            configs: Arc::new(pg::PgConfigs::new(pool.clone())),
            settings: Arc::new(pg::PgSettings::new(pool.clone())),
            people: Arc::new(pg::PgPeople::new(pool)),
        })
    }

    /// Empty seams: every read answers "nothing", every write answers "no".
    pub fn empty() -> Arc<Self> {
        pg::stub::seams()
    }
}

/// The seams for this request: whatever a test attached, else the production ones.
///
/// The fallback is why no layer is needed: `routes::router` applies `.with_state(..)` after
/// this subtree is mounted, so a state-dependent middleware cannot be attached here and a
/// handler is the first place the state value exists. Building the production set is six
/// `Arc` allocations over clones of an already-cheap pool handle.
pub fn request_seams(state: &crate::state::AppState, request: &axum::extract::Request) -> Arc<Seams> {
    match request.extensions().get::<Arc<Seams>>() {
        Some(seams) => seams.clone(),
        None => Seams::production(state.infra.pool.clone()),
    }
}
