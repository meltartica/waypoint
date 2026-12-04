//! The one error type every layer shares.
//!
//! Ported from `packages/utils/src/error-handler.ts` (`WaypointHttpError` plus the
//! `{success:false,error:{code,message,retryable}}` envelope). Three things are
//! kept, and one is made mechanical:
//!
//! - **`code()` is a stable machine string.** A client branches on it, so it must
//!   not drift with a message or a status. It is a `&'static str`, not a field,
//!   so a variant cannot be constructed with a fresh code by accident.
//! - **`status()` and `retryable()` are properties of the variant**, not of the
//!   call site. The TS version took all three as constructor arguments with
//!   defaults, so `new WaypointHttpError(msg)` quietly became a 500.
//! - **The envelope shape is unchanged**, because five protocol surfaces and the
//!   dashboard already parse it.
//!
//! ## The redaction rule
//!
//! A message names the **field** and the **rule**, never the value. This is the
//! same rule `redact.rs` enforces on the audit diff, and it exists because error
//! messages reach logs and responses: `PERSONALIZATION_KEY is too short` is
//! actionable, while `PERSONALIZATION_KEY "hunter2" is too short` writes the
//! secret to disk. Every variant here is therefore composed of `&'static str`
//! facts, and [`GatewayError::envelope`] serialises exactly three keys, so a
//! caller cannot smuggle a payload through it.
//!
//! [`GatewayError::Internal`] is the one variant that carries a `String`; its
//! constructor (`GatewayError::internal`) documents that the text must already be
//! safe, i.e. it must never be built from a value that was read out of a row.

use serde::Serialize;

/// Why a stored `v1:` ciphertext could not be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CipherFault {
    /// Not four colon-separated parts, or not the `v1` prefix.
    Envelope,
    /// A part is not base64, or the IV/tag has the wrong length.
    Encoding,
    /// The GCM tag did not verify: the row (or the key) is not the one it was
    /// written with. This is the tamper case and it must never yield plaintext.
    Authentication,
    /// The authenticated plaintext is not UTF-8. Cannot happen for a row this
    /// crate wrote; kept so the failure is named rather than panicking.
    Utf8,
}

impl CipherFault {
    /// A short, value-free description, safe to log and to return to a client.
    pub fn detail(self) -> &'static str {
        match self {
            Self::Envelope => "not a v1:<iv>:<tag>:<data> envelope",
            Self::Encoding => "envelope part is not valid base64 or has the wrong length",
            Self::Authentication => "authentication tag did not verify",
            Self::Utf8 => "decrypted bytes are not UTF-8",
        }
    }
}

/// Everything this crate can fail with, and the envelope the API returns for it.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GatewayError {
    /// No encryption key is configured.
    ///
    /// Every **write** answers this rather than storing the value in the clear,
    /// and the caller maps it to `503`. Failing closed is the whole point: the
    /// alternative silently downgrades every row written before someone notices
    /// the missing environment variable (`AGENTS.md` §9).
    #[error("personalization encryption is not configured; set PERSONALIZATION_KEY")]
    EncryptionUnavailable,

    /// A stored value could not be opened. See [`CipherFault`].
    #[error("stored value cannot be decrypted: {fault:?}")]
    InvalidCiphertext {
        /// Which structural step failed.
        fault: CipherFault,
    },

    /// The configured key is unusable (too short, wrong encoding).
    ///
    /// Raised at boot or at first use rather than at the first request that
    /// needs it, because a key that only fails when someone saves a memory is a
    /// bug nobody finds until it matters.
    #[error("encryption key is not usable: {detail}")]
    InvalidKey {
        /// What is wrong with the key, never the key itself.
        detail: &'static str,
    },

    /// A request field failed a value rule. Carries the field name and the rule.
    #[error("invalid {field}: {rule}")]
    Validation {
        /// The field that failed, e.g. `"email"`.
        field: &'static str,
        /// The rule it failed, e.g. `"must be at least 8 characters"`.
        rule: &'static str,
    },

    /// A bucket is empty. `retry_after_secs` is the rest of the window.
    #[error("rate limit exceeded")]
    RateLimited {
        /// Whole seconds until the window resets.
        retry_after_secs: u64,
    },

    /// A bug or an unclassified failure. The detail must already be safe.
    #[error("{detail}")]
    Internal {
        /// Value-free description, see the module docs.
        detail: String,
    },
}

impl GatewayError {
    /// A ciphertext fault, with no bytes of the value attached.
    pub fn invalid_ciphertext(fault: CipherFault) -> Self {
        Self::InvalidCiphertext { fault }
    }

    /// An unusable key. `detail` must describe the problem, not the key.
    pub fn invalid_key(detail: &'static str) -> Self {
        Self::InvalidKey { detail }
    }

    /// A failed value rule on `field`.
    pub fn validation(field: &'static str, rule: &'static str) -> Self {
        Self::Validation { field, rule }
    }

    /// An unclassified failure. `detail` must already be free of values.
    pub fn internal(detail: impl Into<String>) -> Self {
        Self::Internal {
            detail: detail.into(),
        }
    }

    /// The stable machine code. Clients branch on this, so it never changes for
    /// an existing variant.
    pub fn code(&self) -> &'static str {
        match self {
            Self::EncryptionUnavailable => "ENCRYPTION_UNAVAILABLE",
            Self::InvalidCiphertext { .. } => "INVALID_CIPHERTEXT",
            Self::InvalidKey { .. } => "INVALID_KEY",
            Self::Validation { .. } => "VALIDATION_ERROR",
            Self::RateLimited { .. } => "RATE_LIMITED",
            Self::Internal { .. } => "INTERNAL_ERROR",
        }
    }

    /// The HTTP status the API should answer with.
    ///
    /// `ENCRYPTION_UNAVAILABLE` is **503**, not 500: the instance is
    /// misconfigured, and the request would succeed once an operator sets the
    /// variable. It is the status `AGENTS.md` §9 names for this case.
    pub fn status(&self) -> u16 {
        match self {
            Self::EncryptionUnavailable => 503,
            Self::InvalidCiphertext { .. } | Self::InvalidKey { .. } | Self::Internal { .. } => 500,
            Self::Validation { .. } => 400,
            Self::RateLimited { .. } => 429,
        }
    }

    /// Whether the same request may succeed unchanged later.
    ///
    /// Only a rate limit qualifies. A tampered row and a missing key both stay
    /// broken for this request, and telling a client to retry them turns one
    /// error into a loop.
    pub fn retryable(&self) -> bool {
        matches!(self, Self::RateLimited { .. })
    }

    /// The wire envelope `{"success":false,"error":{code,message,retryable}}`.
    pub fn envelope(&self) -> ErrorEnvelope {
        ErrorEnvelope {
            success: false,
            error: ErrorDetail {
                code: self.code(),
                message: self.to_string(),
                retryable: self.retryable(),
            },
        }
    }
}

/// `Retry-After`, when a variant carries one. `None` for everything else,
/// including `429 budget_exceeded`-style cases where the wait is a whole period
/// and a seconds header would be a lie (`AGENTS.md` §9).
pub fn retry_after_seconds(err: &GatewayError) -> Option<u64> {
    match err {
        GatewayError::RateLimited { retry_after_secs } => Some(*retry_after_secs),
        _ => None,
    }
}

/// The body every non-protocol surface returns for a [`GatewayError`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ErrorEnvelope {
    /// Always `false`. Kept as a field because the dashboard checks it.
    pub success: bool,
    /// The failure.
    pub error: ErrorDetail,
}

/// The inner object of [`ErrorEnvelope`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ErrorDetail {
    /// See [`GatewayError::code`].
    pub code: &'static str,
    /// A sentence naming the field and the rule.
    pub message: String,
    /// See [`GatewayError::retryable`].
    pub retryable: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The code is the contract: a client that branches on
    /// `ENCRYPTION_UNAVAILABLE` must keep working when the message is reworded.
    /// Two variants sharing a code would make `code()` ambiguous, so the set is
    /// pinned here.
    #[test]
    fn every_variant_has_a_distinct_stable_code() {
        let all = [
            GatewayError::EncryptionUnavailable,
            GatewayError::invalid_ciphertext(CipherFault::Authentication),
            GatewayError::invalid_key("too short"),
            GatewayError::validation("email", "must be an email address"),
            GatewayError::RateLimited {
                retry_after_secs: 3,
            },
            GatewayError::internal("boom"),
        ];
        let mut codes: Vec<&str> = all.iter().map(GatewayError::code).collect();
        codes.sort_unstable();
        let before = codes.len();
        codes.dedup();
        assert_eq!(codes.len(), before, "two variants share a code: {codes:?}");
        assert_eq!(all[0].status(), 503, "a missing key is 503, not 500");
    }

    /// The redaction rule, made checkable: an error can name the field, the rule
    /// and the problem, and there is no variant shape that accepts the value.
    #[test]
    fn an_error_names_the_field_and_never_the_value() {
        let value = "sk-live-9f3c2b";
        let err = GatewayError::invalid_key("PERSONALIZATION_KEY is too short to be a secret");
        let rendered = format!("{err} {}", serde_json::to_string(&err.envelope()).unwrap());
        assert!(rendered.contains("PERSONALIZATION_KEY"));
        assert!(!rendered.contains(value));
        // Exactly three keys, so no caller can smuggle a payload into the body.
        let body = serde_json::to_value(err.envelope()).unwrap();
        let inner = body["error"].as_object().unwrap();
        assert_eq!(inner.len(), 3, "{body}");
        assert_eq!(body["success"], serde_json::json!(false));
    }

    /// Only a rate limit is retryable, and only it carries `Retry-After`.
    #[test]
    fn only_a_rate_limit_says_retry_later() {
        let limited = GatewayError::RateLimited {
            retry_after_secs: 12,
        };
        assert!(limited.retryable());
        assert_eq!(retry_after_seconds(&limited), Some(12));
        assert!(!GatewayError::EncryptionUnavailable.retryable());
        assert_eq!(
            retry_after_seconds(&GatewayError::EncryptionUnavailable),
            None
        );
    }
}
