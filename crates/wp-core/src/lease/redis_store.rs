//! The production lease store: one Redis command connection, reconnecting,
//! with a hard deadline on every command.
//!
//! Separate from `lease.rs` because it is transport, not policy: the fail-closed
//! decision lives in `with_lease` and is provable without a server, while every
//! line here needs one.

use std::time::Duration;

use redis::aio::ConnectionManager;

use super::{ttl_millis, LeaseError, LeaseStore, COMMAND_TIMEOUT, RELEASE_LUA, RENEW_LUA};

/// The production store: one command connection, reconnecting, with a deadline on
/// every command.
#[derive(Clone)]
pub struct RedisLeaseStore {
    connection: ConnectionManager,
    command_timeout: Duration,
}

impl std::fmt::Debug for RedisLeaseStore {
    /// Prints neither the connection nor the URL: a `ConnectionManager` holds the
    /// `REDIS_URL`, which carries the password.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RedisLeaseStore")
            .field("command_timeout", &self.command_timeout)
            .finish_non_exhaustive()
    }
}

impl RedisLeaseStore {
    /// Connect from `REDIS_URL`, or `None` when it is unset.
    ///
    /// `None` is the correct answer for a single-process deployment: there is no
    /// other replica to lock against, and connecting anyway would log connection
    /// errors on a stack that works fine without Redis.
    pub async fn from_env() -> Option<Self> {
        let url = std::env::var("REDIS_URL").ok()?;
        let url = url.trim().to_owned();
        if url.is_empty() {
            return None;
        }
        Self::connect(&url).await.ok()
    }

    /// Connect, with the connect itself bounded so a wedged DNS cannot hang boot.
    pub async fn connect(url: &str) -> Result<Self, LeaseError> {
        let client = redis::Client::open(url).map_err(|_| LeaseError::new("invalid REDIS_URL"))?;
        let connection = tokio::time::timeout(COMMAND_TIMEOUT, ConnectionManager::new(client))
            .await
            .map_err(|_| LeaseError::new("connect timed out"))?
            .map_err(|_| LeaseError::new("connect failed"))?;
        Ok(Self {
            connection,
            command_timeout: COMMAND_TIMEOUT,
        })
    }
}

impl LeaseStore for RedisLeaseStore {
    async fn acquire(&self, key: &str, token: &str, ttl: Duration) -> Result<bool, LeaseError> {
        let mut connection = self.connection.clone();
        let mut command = redis::cmd("SET");
        command
            .arg(key)
            .arg(token)
            .arg("PX")
            .arg(ttl_millis(ttl))
            .arg("NX");
        let reply = tokio::time::timeout(
            self.command_timeout,
            command.query_async::<Option<String>>(&mut connection),
        )
        .await;
        match reply {
            // Only the string "OK" means we won; a nil reply means NX refused us.
            Ok(Ok(Some(_))) => Ok(true),
            Ok(Ok(None)) => Ok(false),
            Ok(Err(_)) => Err(LeaseError::new("acquire failed")),
            Err(_) => Err(LeaseError::new("acquire timed out")),
        }
    }

    async fn renew(&self, key: &str, token: &str, ttl: Duration) -> Result<bool, LeaseError> {
        let mut connection = self.connection.clone();
        let script = redis::Script::new(RENEW_LUA);
        let mut invocation = script.key(key);
        invocation.arg(token).arg(ttl_millis(ttl));
        let reply = tokio::time::timeout(
            self.command_timeout,
            invocation.invoke_async::<i64>(&mut connection),
        )
        .await;
        match reply {
            Ok(Ok(held)) => Ok(held == 1),
            Ok(Err(_)) => Err(LeaseError::new("renew failed")),
            Err(_) => Err(LeaseError::new("renew timed out")),
        }
    }

    async fn release(&self, key: &str, token: &str) -> Result<(), LeaseError> {
        let mut connection = self.connection.clone();
        let script = redis::Script::new(RELEASE_LUA);
        let mut invocation = script.key(key);
        invocation.arg(token);
        let reply = tokio::time::timeout(
            self.command_timeout,
            invocation.invoke_async::<i64>(&mut connection),
        )
        .await;
        match reply {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(_)) => Err(LeaseError::new("release failed")),
            Err(_) => Err(LeaseError::new("release timed out")),
        }
    }
}
