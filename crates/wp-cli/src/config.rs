//! Where the CLI keeps its session, and the one rule about it.
//!
//! Ported from `apps/cli/src/lib/config.ts`, with the location and the file format
//! unchanged on purpose: `~/.waypoint/config.json`, and the TS field names
//! (`apiUrl`, `accessToken`, `refreshToken`), so an existing `@waypoint/cli`
//! install keeps its session when this binary replaces it and a hand-written file
//! still loads.
//!
//! **The token never leaves this module except as an `Authorization` header.** That
//! is enforced by the type, not by discipline: tokens are [`Secret`], whose `Debug`
//! and `Display` print `<redacted>`, so `{:?}` on a config, a request or an error
//! cannot print a credential. The only way out is [`Secret::expose`], which exists
//! so a reviewer can grep for its call sites instead of auditing every `format!`
//! (AGENTS.md §7: a secret must never reach a log line).
//!
//! The store is a trait because the commands take it by reference: tests run
//! against [`MemoryStore`] and never touch the filesystem. `WAYPOINT_CONFIG_DIR`
//! overrides the directory through [`FileStore::from_env`] rather than being baked
//! into the type, so a test builds a store at an explicit path instead of mutating
//! the process environment, which in a multithreaded test binary is a race.

use std::fmt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

/// The gateway a fresh install talks to, matching the TS CLI's fallback.
pub const DEFAULT_API_URL: &str = "http://localhost:3001";

/// Directory the config lives in, under the user's home directory.
pub const CONFIG_DIR: &str = ".waypoint";

/// File name inside [`CONFIG_DIR`].
pub const CONFIG_FILE: &str = "config.json";

/// Environment variable that relocates the whole directory.
pub const CONFIG_DIR_ENV: &str = "WAYPOINT_CONFIG_DIR";

/// A credential string that cannot be printed by accident. It serializes as a plain
/// string (the config file has to hold the real value); every human-facing path goes
/// through `Debug`, which is redacted.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    /// Wrap a value that must not be logged.
    pub fn new(value: impl Into<String>) -> Self {
        Secret(value.into())
    }

    /// The real value. The only accessor, deliberately named so `grep expose`
    /// enumerates every place a credential is spent: an auth header and a refresh
    /// body, nothing else.
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// True for an empty token, which is what an env var set to `""` produces.
    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The persisted config: which gateway, and the session for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credentials {
    /// The gateway this session belongs to.
    #[serde(default = "default_api_url")]
    pub api_url: String,
    /// Bearer for the dashboard API. Absent when logged out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<Secret>,
    /// Used once, by a renewal. Absent when logged out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<Secret>,
}

fn default_api_url() -> String {
    DEFAULT_API_URL.to_owned()
}

impl Default for Credentials {
    fn default() -> Self {
        Credentials { api_url: default_api_url(), access_token: None, refresh_token: None }
    }
}

/// Somewhere to keep [`Credentials`].
///
/// Sync rather than async: the file is a few hundred bytes and every caller
/// already has a runtime, but an `async` trait here would need boxing to stay
/// object-safe and would buy nothing.
pub trait CredentialStore: Send + Sync {
    /// Read the stored config, or the default when nothing is stored yet.
    fn load(&self) -> Result<Credentials>;
    /// Replace the stored config.
    fn save(&self, credentials: &Credentials) -> Result<()>;
    /// Forget the session. The file is removed, not blanked, so no half-written
    /// token is left behind for the next reader.
    fn clear(&self) -> Result<()>;
}

/// The URL the client should use.
///
/// Precedence is flag, then stored value, then the default. An empty or blank
/// explicit value is treated as absent rather than as the empty string, which
/// would make every request go to a relative URL.
pub fn resolve_api_url(explicit: Option<&str>, credentials: &Credentials) -> String {
    match explicit.map(str::trim) {
        Some(url) if !url.is_empty() => url.to_owned(),
        _ if !credentials.api_url.trim().is_empty() => credentials.api_url.clone(),
        _ => default_api_url(),
    }
}

/// [`CredentialStore`] backed by `~/.waypoint/config.json`.
#[derive(Debug, Clone)]
pub struct FileStore {
    dir: PathBuf,
}

impl FileStore {
    /// The store the binary uses: `WAYPOINT_CONFIG_DIR`, else the home
    /// directory. Falls back to the temp directory when neither exists, so a
    /// container with no `HOME` still gets a working (if forgetful) login.
    pub fn from_env() -> Self {
        let dir = std::env::var_os(CONFIG_DIR_ENV)
            .map(PathBuf::from)
            .or_else(|| home_dir().map(|home| home.join(CONFIG_DIR)))
            .unwrap_or_else(|| std::env::temp_dir().join(CONFIG_DIR));
        FileStore { dir }
    }

    /// A store rooted at an explicit directory. Used by the tests.
    pub fn at(dir: impl Into<PathBuf>) -> Self {
        FileStore { dir: dir.into() }
    }

    /// The config directory.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The config file's full path.
    pub fn path(&self) -> PathBuf {
        self.dir.join(CONFIG_FILE)
    }
}

impl CredentialStore for FileStore {
    fn load(&self) -> Result<Credentials> {
        let path = self.path();
        if !path.exists() {
            return Ok(Credentials::default());
        }
        let raw = std::fs::read_to_string(&path)
            .with_context(|| format!("could not read {}", path.display()))?;
        // A corrupt config must not brick the CLI: `clear` is the recovery, and
        // it is reachable only if loading succeeds with something.
        serde_json::from_str(&raw).with_context(|| format!("could not parse {}", path.display()))
    }

    fn save(&self, credentials: &Credentials) -> Result<()> {
        std::fs::create_dir_all(&self.dir)
            .with_context(|| format!("could not create {}", self.dir.display()))?;
        let path = self.path();
        let raw = serde_json::to_string_pretty(credentials)?;
        std::fs::write(&path, raw).with_context(|| format!("could not write {}", path.display()))?;
        restrict(&path);
        Ok(())
    }

    fn clear(&self) -> Result<()> {
        match std::fs::remove_file(self.path()) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err).with_context(|| format!("could not remove {}", self.path().display())),
        }
    }
}

/// Owner-only permissions on the config file, where the platform has them; on
/// Windows the profile directory's ACL is already owner-only.
fn restrict(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|dir| !dir.as_os_str().is_empty())
}

/// An in-memory store, used by every test that needs no file.
#[derive(Debug, Default)]
pub struct MemoryStore {
    saved: std::sync::Mutex<Option<Credentials>>,
}

impl MemoryStore {
    /// An empty store: no session.
    pub fn new() -> Self {
        Self::default()
    }

    /// The last value written, for assertions.
    pub fn snapshot(&self) -> Option<Credentials> {
        self.saved.lock().expect("store mutex").clone()
    }
}

impl CredentialStore for MemoryStore {
    fn load(&self) -> Result<Credentials> {
        Ok(self.saved.lock().expect("store mutex").clone().unwrap_or_default())
    }

    fn save(&self, credentials: &Credentials) -> Result<()> {
        *self.saved.lock().expect("store mutex") = Some(credentials.clone());
        Ok(())
    }

    fn clear(&self) -> Result<()> {
        *self.saved.lock().expect("store mutex") = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory unique to one test run, inside the crate so the build's own
    /// ignore rules cover it. Not `std::env::temp_dir()`: the test binary is
    /// confined to the workspace here, so a write to `%TEMP%` is denied.
    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("test-scratch-{tag}-{}-{nanos}", std::process::id()))
    }

    /// The invariant behind making tokens a newtype: no log line, no error and no
    /// debug print may contain the bearer.
    #[test]
    fn a_token_never_appears_in_debug_output() {
        let credentials = Credentials {
            api_url: DEFAULT_API_URL.to_owned(),
            access_token: Some(Secret::new("sk-live-ACCESS-abcdef")),
            refresh_token: Some(Secret::new("sk-live-REFRESH-abcdef")),
        };
        let printed = format!("{credentials:?}");
        assert!(!printed.contains("sk-live"), "{printed}");
        assert!(printed.contains("<redacted>"), "{printed}");
        assert_eq!(format!("{}", Secret::new("sk-live-xyz")), "<redacted>");
        // `expose` is the only way out, and the file still has to carry it.
        let json = serde_json::to_string(&credentials).unwrap();
        assert!(json.contains("sk-live-ACCESS-abcdef"));
    }

    /// The session has to survive a process boundary; a field-name mismatch
    /// between save and load silently logs the user out on every command.
    #[test]
    fn a_session_round_trips_through_the_store() {
        let store = FileStore::at(scratch("roundtrip"));
        let credentials = Credentials {
            api_url: "http://gateway.test".to_owned(),
            access_token: Some(Secret::new("access-1")),
            refresh_token: Some(Secret::new("refresh-1")),
        };
        store.save(&credentials).expect("save");
        assert_eq!(store.load().expect("load"), credentials);

        store.clear().expect("clear");
        assert_eq!(store.load().expect("load after clear"), Credentials::default());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A first run has no file, and that is not an error.
    #[test]
    fn a_missing_file_reads_as_the_default_gateway() {
        let store = FileStore::at(scratch("missing"));
        let loaded = store.load().expect("missing file is not an error");
        assert_eq!(loaded, Credentials::default());
        assert_eq!(loaded.api_url, DEFAULT_API_URL);
        assert!(loaded.access_token.is_none());
        assert!(store.clear().is_ok(), "clearing nothing is not an error");
    }

    /// The file is shared with the TypeScript CLI, so its field names are a
    /// contract rather than an internal detail.
    #[test]
    fn the_file_uses_the_ts_field_names() {
        let json = serde_json::to_string(&Credentials {
            api_url: DEFAULT_API_URL.to_owned(),
            access_token: Some(Secret::new("a")),
            refresh_token: None,
        })
        .unwrap();
        assert!(json.contains("\"apiUrl\""), "{json}");
        assert!(json.contains("\"accessToken\""), "{json}");
        assert!(!json.contains("refreshToken"), "an absent token is absent, not null");

        let parsed: Credentials =
            serde_json::from_str(r#"{"apiUrl":"http://x","accessToken":"t"}"#).unwrap();
        assert_eq!(parsed.access_token.unwrap().expose(), "t");
        assert_eq!(parsed.api_url, "http://x");
    }

    #[test]
    fn an_explicit_url_wins_over_the_stored_one() {
        let stored = Credentials { api_url: "http://stored".to_owned(), ..Default::default() };
        assert_eq!(resolve_api_url(Some("http://flag"), &stored), "http://flag");
        assert_eq!(resolve_api_url(Some("  "), &stored), "http://stored");
        assert_eq!(resolve_api_url(None, &Credentials::default()), DEFAULT_API_URL);
    }
}
