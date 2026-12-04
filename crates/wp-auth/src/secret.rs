//! Resolving `JWT_SECRET`, with no fallback.
//!
//! Ported from `jwtSecret()` and `PUBLISHED_PLACEHOLDER_SECRETS` in
//! `apps/api/src/services/auth.ts`; the rule is quoted from `AGENTS.md` §7:
//! "`JWT_SECRET` has no fallback, and the two `.env.example` placeholders are
//! rejected: a default would be a silent total auth bypass. Resolved lazily so a
//! missing key names the variable instead of crashing at module load."
//!
//! ## Why a fallback is worse than a crash
//!
//! Every token this instance issues is signed with this value, and the verifier
//! trusts anything signed with it. A default — any default, even a random one
//! generated at boot — means a deployment that forgot the variable keeps working,
//! and every replica signs with a *different* secret, so sessions bounce between
//! pods in a way that looks like flaky auth. A **published** default is worse
//! still: `change-this-to-a-random-secret` ships in `.env.example`, so anyone who
//! can read the repository can mint an administrator session. Two placeholders are
//! therefore rejected by exact value, and the error says which variable to set.
//!
//! ## Why it is lazy
//!
//! Reading the environment at module load makes a missing key a crash before any
//! handler exists, which surfaces as "the API will not start" with a stack trace
//! in a log nobody reads. Resolving on use puts the failure on the first request
//! that needs a token and names `JWT_SECRET` in the message, and it lets a test
//! supply its own value without touching the process environment.

use std::fmt;
use std::sync::OnceLock;

/// The variable this instance's tokens are signed with.
pub const JWT_SECRET_ENV: &str = "JWT_SECRET";

/// The values that ship in `.env.example`, which are published and so not secrets.
pub const PUBLISHED_PLACEHOLDERS: [&str; 2] = [
    "change-this-to-a-random-secret",
    "dev-secret-change-me",
];

/// Why there is no usable secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretError {
    /// The variable is unset, empty or whitespace.
    Missing,
    /// It holds one of the published `.env.example` values.
    PublishedPlaceholder,
}

impl SecretError {
    /// The stable machine code for a misconfigured instance.
    #[must_use]
    pub const fn code(self) -> &'static str {
        "AUTH_MISCONFIGURED"
    }

    /// The HTTP status: 500, because no request can succeed until an operator acts.
    #[must_use]
    pub const fn status(self) -> u16 {
        500
    }

    /// A sentence that names the **variable** and never the value it holds.
    ///
    /// Same redaction rule as `wp_core::error`: an error message reaches logs and
    /// responses, so it names the field and the rule. Echoing the secret back would
    /// write it to disk.
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::Missing => format!(
                "{JWT_SECRET_ENV} is not set. Generate one with `openssl rand -hex 32` and set it in .env. Every token this instance issues is signed with it."
            ),
            Self::PublishedPlaceholder => format!(
                "{JWT_SECRET_ENV} is still one of the values published in .env.example, so it is not a secret. Generate one with `openssl rand -hex 32`."
            ),
        }
    }
}

impl fmt::Display for SecretError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

impl std::error::Error for SecretError {}

/// The signing key, resolved and validated.
#[derive(Clone, PartialEq, Eq)]
pub struct JwtSecret {
    bytes: Vec<u8>,
}

impl fmt::Debug for JwtSecret {
    /// Never prints the key. A derived `Debug` here would put the secret in any log
    /// line that formatted a struct holding one.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JwtSecret")
            .field("configured", &true)
            .field("bytes", &self.bytes.len())
            .finish()
    }
}

impl JwtSecret {
    /// Validate a value that is already in hand.
    pub fn from_secret(raw: &str) -> Result<Self, SecretError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(SecretError::Missing);
        }
        if PUBLISHED_PLACEHOLDERS.contains(&trimmed) {
            return Err(SecretError::PublishedPlaceholder);
        }
        Ok(Self {
            bytes: trimmed.as_bytes().to_vec(),
        })
    }

    /// Validate the value a lookup returns.
    ///
    /// Taking the lookup rather than reading the environment is what makes the rule
    /// testable offline: a test supplies `None`, a placeholder and a real value
    /// without mutating the process environment, which is shared by every test in
    /// the binary and cannot be set safely from several threads.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, SecretError> {
        match lookup(JWT_SECRET_ENV) {
            None => Err(SecretError::Missing),
            Some(value) => Self::from_secret(&value),
        }
    }

    /// Resolve from the process environment. Called on use, never at module load.
    pub fn from_env() -> Result<Self, SecretError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// The process-wide secret, resolved on first use.
    ///
    /// Cached even when it failed: a missing variable is a deployment fact, and
    /// re-reading the environment on every request would turn a misconfiguration
    /// into a syscall per request. The error is `Copy`, so the failure is cheap to
    /// hand back.
    pub fn shared() -> Result<&'static Self, SecretError> {
        static SHARED: OnceLock<Result<JwtSecret, SecretError>> = OnceLock::new();
        SHARED
            .get_or_init(Self::from_env)
            .as_ref()
            .map_err(|err| *err)
    }

    /// The key material. Only the HMAC needs it.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The invariant, first half: no fallback. A missing variable is an error whose
    /// message **names `JWT_SECRET`** rather than a default that would sign tokens
    /// with a string from this repository.
    #[test]
    fn a_missing_secret_is_an_error_that_names_the_variable() {
        let err = JwtSecret::from_lookup(|_| None).expect_err("no fallback");
        assert_eq!(err, SecretError::Missing);
        assert_eq!(err.status(), 500);
        let message = err.message();
        assert!(message.contains(JWT_SECRET_ENV), "{message}");
        assert!(message.contains("openssl rand -hex 32"), "{message}");
        // Whitespace is not a secret either.
        assert_eq!(
            JwtSecret::from_lookup(|_| Some("   ".into())).expect_err("blank"),
            SecretError::Missing
        );
    }

    /// The invariant, second half: both `.env.example` placeholders are refused,
    /// because they are published and a published "secret" is a total bypass.
    #[test]
    fn both_published_placeholders_are_rejected() {
        for placeholder in PUBLISHED_PLACEHOLDERS {
            let err = JwtSecret::from_secret(placeholder).expect_err(placeholder);
            assert_eq!(err, SecretError::PublishedPlaceholder);
            assert!(err.message().contains(JWT_SECRET_ENV));
            // Trimming happens before the comparison, so a trailing newline from
            // `.env` parsing cannot smuggle a placeholder through.
            assert_eq!(
                JwtSecret::from_secret(&format!("{placeholder}\n")).expect_err("trailing newline"),
                SecretError::PublishedPlaceholder
            );
        }
    }

    /// A real value is accepted, trimmed, and never rendered — a `JwtSecret` in a
    /// `{:?}` must not put the key in a log.
    #[test]
    fn a_real_secret_is_accepted_and_never_printed() {
        let secret = JwtSecret::from_secret("  9f2c1d7e4b6a8c0d1e3f5a7b9c2d4e6f  ").expect("valid");
        assert_eq!(secret.as_bytes(), b"9f2c1d7e4b6a8c0d1e3f5a7b9c2d4e6f");
        let rendered = format!("{secret:?}");
        assert!(!rendered.contains("9f2c1d7e"), "{rendered}");
        assert!(rendered.contains("configured"));
        assert_eq!(JwtSecret::from_secret("a").expect("short but set").as_bytes(), b"a");
    }

    /// Resolution is lazy and total: asking for the shared secret at any moment
    /// answers a result instead of panicking, which is what keeps a missing key from
    /// becoming a crash at module load.
    #[test]
    fn resolving_the_shared_secret_is_lazy_and_never_panics() {
        let first = JwtSecret::shared();
        let second = JwtSecret::shared();
        assert_eq!(first.is_ok(), second.is_ok());
        // A unit test may or may not have `JWT_SECRET`; both are a state, not a panic.
        if let Err(err) = first {
            assert!(err.message().contains(JWT_SECRET_ENV));
        }
    }
}
