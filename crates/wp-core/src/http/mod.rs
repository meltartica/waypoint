//! Retries and admission: how long to wait before trying again, and whether the
//! caller may try at all.
//!
//! Both are pure policy with no I/O of their own, which is why they are separate
//! files: `backoff` decides *when* a second attempt is worth making, `ratelimit`
//! decides *whether* one is allowed.

pub mod backoff;
pub mod ratelimit;

pub use backoff::{attempt_delay, with_backoff, BackoffOptions};
pub use ratelimit::{RateLimitResult, RateLimiter, RateLimiterOptions};
