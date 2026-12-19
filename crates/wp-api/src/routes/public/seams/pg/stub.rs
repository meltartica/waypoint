//! A seam set that answers "nothing here" and performs no write.
//!
//! A real implementation of every trait rather than `#[cfg(test)]`, so a build without a
//! database (a route test, a health probe) still assembles every route. It is also the base a
//! test's stub extends: [`seams`] returns the whole set, and a test replaces the one seam it
//! cares about.

use std::sync::Arc;

use futures::future::BoxFuture;
use serde_json::Value;

use crate::routes::public::common::CallerError;
use wp_features::person::PersonContext;

use super::super::{
    Configs, Keys, NewUser, People, SessionView, Sessions, Settings, UserView, Users,
};

/// No users.
pub struct NoUsers;

impl Users for NoUsers {
    fn count(&self) -> BoxFuture<'_, Option<i64>> {
        Box::pin(async { Some(0) })
    }
    fn find(&self, _user_id: String) -> BoxFuture<'_, Option<UserView>> {
        Box::pin(async { None })
    }
    fn id_for_email(&self, _email: String) -> BoxFuture<'_, Option<String>> {
        Box::pin(async { None })
    }
    fn create(&self, _new: NewUser) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async { Err("no storage is attached".to_owned()) })
    }
    fn update_profile(
        &self,
        _user_id: String,
        _name: Option<String>,
        _email: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("no storage is attached".to_owned()) })
    }
    fn set_password(&self, _user_id: String, _password_hash: String) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn set_two_factor(
        &self,
        _user_id: String,
        _enabled: bool,
        _secret: Option<String>,
        _codes: Option<Vec<String>>,
    ) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
}

/// No sessions.
pub struct NoSessions;

impl Sessions for NoSessions {
    fn list(&self, _user_id: String, _limit: i64) -> BoxFuture<'_, Vec<SessionView>> {
        Box::pin(async { Vec::new() })
    }
    fn revoke(&self, _user_id: String, _session_id: String) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn revoke_all_except(&self, _user_id: String, _keep: Option<String>) -> BoxFuture<'_, i64> {
        Box::pin(async { 0 })
    }
    fn open(
        &self,
        _user_id: String,
        _user_agent: Option<String>,
        _ip: Option<String>,
    ) -> BoxFuture<'_, Option<String>> {
        Box::pin(async { None })
    }
}

/// No keys.
pub struct NoKeys;

impl Keys for NoKeys {
    fn list(&self, _user_id: String) -> BoxFuture<'_, Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
    fn find(&self, _user_id: String, _id: String) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn create(&self, _user_id: String, _row: Value) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn update(&self, _user_id: String, _id: String, _patch: Value) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn delete(&self, _user_id: String, _id: String) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
    fn rotate(
        &self,
        _user_id: String,
        _id: String,
        _next: Value,
        _grace_ms: i64,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn grace(
        &self,
        _user_id: String,
        _id: String,
        _expires_at: Option<String>,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
}

/// No provider overrides.
pub struct NoConfigs;

impl Configs for NoConfigs {
    fn list(&self, _user_id: String) -> BoxFuture<'_, Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
    fn find(&self, _user_id: String, _provider: String) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn upsert(
        &self,
        _user_id: String,
        _provider: String,
        _fields: Value,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn delete(&self, _user_id: String, _provider: String) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
}

/// No stored blobs, which is a fresh install: every caller falls back to its template.
pub struct NoSettings;

impl Settings for NoSettings {
    fn rows(&self) -> BoxFuture<'_, Option<std::collections::BTreeMap<String, Value>>> {
        Box::pin(async { Some(std::collections::BTreeMap::new()) })
    }
    fn write(&self, _pairs: Vec<(String, Value)>) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }
}

/// Nothing known about anybody.
pub struct NoPeople;

impl People for NoPeople {
    fn context(
        &self,
        _user_id: String,
        _personalize: Option<bool>,
    ) -> BoxFuture<'_, PersonContext> {
        Box::pin(async { PersonContext::default() })
    }
}

/// The whole empty set.
pub fn seams() -> Arc<super::super::Seams> {
    Arc::new(super::super::Seams {
        users: Arc::new(NoUsers),
        sessions: Arc::new(NoSessions),
        keys: Arc::new(NoKeys),
        configs: Arc::new(NoConfigs),
        settings: Arc::new(NoSettings),
        people: Arc::new(NoPeople),
    })
}

/// The refusal a stub write returns, kept in one place so tests can match it.
pub fn no_storage() -> CallerError {
    CallerError::unavailable("NO_STORAGE", "No storage is attached to this surface.")
}
