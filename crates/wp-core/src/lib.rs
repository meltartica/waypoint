//! Shared plumbing for every other crate: the error type, the AES-256-GCM
//! envelope, digests, backoff, rate limiting, structured logging, validators,
//! the Redis lease, keyword matching and audit redaction.
//!
//! Ported from `packages/utils/src/*.ts` plus four `apps/api/src/services`
//! modules (`personal-crypto.ts`, `keyword-match.ts`, `lease.ts`, and the
//! reasoning in `redis.ts`).
//!
//! This crate sits directly above `wp-types` and below everything else, so it may
//! not depend on any crate that needs the database, HTTP or the provider registry.
//! Nothing here knows what a `ChatRequest` is; that is the point.
//!
//! ## Why the lease gets its own Redis client
//!
//! `services/redis.ts` is pub/sub: it publishes and never awaits a reply, so its
//! worst failure is a stale cache for ten seconds. A **lease** needs awaited
//! commands and a real failure signal — "did I get the lock" has no
//! fire-and-forget answer — so [`lease`] opens its own command connection with a
//! hard per-command deadline. Sharing the pub/sub client would make a failed
//! `SET NX` look like silence, and silence would have to be read as "acquired".
//! Cross-replica invalidation stays where it is: a hint, best effort, and never a
//! reason to fail a request.
//!
//! ## Failure policy, in one line
//!
//! Everything that can fail closed does: no key means no write ([`crypto`]), an
//! unreachable lease store means no run ([`lease`]). A missed tick is a retry; an
//! unprotected write or a duplicate charge is not.
//!
//! ## What is deliberately not ported
//!
//! `packages/utils/src/encryption.ts`'s unversioned `base64(iv‖tag‖ct)` format.
//! Two parsers for the same column is how "which format is this row" becomes a
//! permanent bug; rows in that form are a migration, not a second decrypt path.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod crypto;
pub mod error;
pub mod http;
pub mod keyword;
pub mod lease;
pub mod log;
pub mod redact;
pub mod validators;

pub use crypto::{
    constant_time_eq, constant_time_eq_str, hash_password, key_fingerprint, password_cost,
    sha256_hex, sha256_hex_bytes, verify_password, PersonalCrypto, BCRYPT_COST, ENVELOPE_PREFIX,
    IV_BYTES, MAX_PASSWORD_BYTES, MIN_PASSPHRASE_BYTES, TAG_BYTES,
};
pub use error::{retry_after_seconds, CipherFault, ErrorDetail, ErrorEnvelope, GatewayError};
pub use http::{
    attempt_delay, with_backoff, BackoffOptions, RateLimitResult, RateLimiter, RateLimiterOptions,
};
pub use keyword::{matches, matches_term, normalize_for_match, MAX_TAIL_CHARS, MIN_PREFIX_CHARS};
pub use lease::{
    renew_interval, ttl_millis, with_lease, LeaseError, LeaseOutcome, LeaseStore, RedisLeaseStore,
    COMMAND_TIMEOUT, KEY_PREFIX, MIN_RENEW_EVERY, RELEASE_LUA, RENEW_LUA,
};
pub use log::{log_error, parse_level, LogConfig, LogFormat};
pub use redact::{diff, is_secret_field, redact_value, REDACTED, SECRET_SUBSTRINGS};
pub use validators::{
    email, http_url, new_password, non_empty, password, positive_int, temperature, top_p,
    EMAIL_MAX_BYTES, PASSWORD_MIN_CHARS,
};

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-core";
