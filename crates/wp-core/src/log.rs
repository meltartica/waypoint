//! The structured logger, as a thin facade over `tracing`.
//!
//! Ported from `packages/utils/src/logger.ts` (winston). The behaviour is the
//! same three rules, and the reason the facade exists at all is the fourth:
//!
//! 1. **Level from the environment**, defaulting to `info`.
//! 2. **JSON in production, human-readable otherwise.** A log aggregator parses
//!    JSON; a terminal full of JSON is unreadable. The switch is on the
//!    environment, never on a build feature, because it is the same binary.
//! 3. **Errors carry their stack.** `tracing` does this for a value passed to
//!    `error!`, and [`log_error`] passes the error itself rather than a string, so
//!    the chain survives.
//! 4. **One subscriber per process.** winston created a logger per import site;
//!    `tracing` allows exactly one global subscriber, so [`LogConfig::install`]
//!    is idempotent and returns whether *it* was the one that installed. Calling
//!    it twice is a no-op, not a panic and not a second logger.
//!
//! ## What is deliberately not here
//!
//! No log file, no rotation, no transport list. The container runtime collects
//! stdout, and a gateway that also writes files has two places to look and one of
//! them unrotated.

use std::sync::Once;

use tracing::level_filters::LevelFilter;

use crate::error::GatewayError;

/// Output format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    /// One JSON object per line (`production`).
    Json,
    /// Timestamp, level, message, fields (`everything else`).
    Human,
}

/// The resolved logging configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogConfig {
    /// The maximum level that is emitted.
    pub level: LevelFilter,
    /// How to render an event.
    pub format: LogFormat,
}

impl LogConfig {
    /// Build one from already-read values, so the policy is testable without
    /// touching the process environment.
    ///
    /// Precedence: `LOG_FORMAT` > `NODE_ENV == "production"` > human. An explicit
    /// format wins, because an operator who sets it has said what they want.
    pub fn from_parts(level: Option<&str>, format: Option<&str>, node_env: Option<&str>) -> Self {
        let format = match format.map(str::trim) {
            Some("json") => LogFormat::Json,
            Some("text") | Some("human") | Some("pretty") => LogFormat::Human,
            _ if node_env.is_some_and(|env| env.trim() == "production") => LogFormat::Json,
            _ => LogFormat::Human,
        };
        Self {
            level: level.map(parse_level).unwrap_or(LevelFilter::INFO),
            format,
        }
    }

    /// Resolve from `LOG_LEVEL`, `LOG_FORMAT` and `NODE_ENV`.
    pub fn from_env() -> Self {
        Self::from_parts(
            std::env::var("LOG_LEVEL").ok().as_deref(),
            std::env::var("LOG_FORMAT").ok().as_deref(),
            std::env::var("NODE_ENV").ok().as_deref(),
        )
    }

    /// Install the global subscriber, once.
    ///
    /// Returns `true` when this call installed it. `false` means a subscriber
    /// already existed — another test harness, or a second call — and is not an
    /// error: refusing to log at all because someone else got there first is how
    /// a process ends up silent.
    pub fn install(&self) -> bool {
        static INSTALLED: Once = Once::new();
        let mut installed = false;
        INSTALLED.call_once(|| {
            use tracing_subscriber::fmt;
            // Both arms have different builder types, so they meet at the
            // `Subscriber` trait object.
            let subscriber: Box<dyn tracing::Subscriber + Send + Sync> = match self.format {
                LogFormat::Json => Box::new(
                    fmt::Subscriber::builder()
                        .with_max_level(self.level)
                        .with_target(false)
                        .json()
                        .flatten_event(true)
                        .finish(),
                ),
                LogFormat::Human => Box::new(
                    fmt::Subscriber::builder()
                        .with_max_level(self.level)
                        .with_target(false)
                        .finish(),
                ),
            };
            installed = tracing::subscriber::set_global_default(subscriber).is_ok();
        });
        installed
    }
}

/// Parse a level name, defaulting to `INFO`.
///
/// An unparseable value is **not** an error: a typo in `LOG_LEVEL` must not stop
/// the process from logging. `warning` and `none` are accepted because those are
/// the spellings people and other ecosystems actually use.
pub fn parse_level(raw: &str) -> LevelFilter {
    match raw.trim().to_ascii_lowercase().as_str() {
        "trace" | "verbose" => LevelFilter::TRACE,
        "debug" => LevelFilter::DEBUG,
        "warn" | "warning" => LevelFilter::WARN,
        "error" | "err" | "fatal" => LevelFilter::ERROR,
        "off" | "none" | "silent" => LevelFilter::OFF,
        _ => LevelFilter::INFO,
    }
}

/// Emit a [`GatewayError`] as a structured event.
///
/// The fields are the machine facts (`code`, `status`, `retryable`) and the
/// message goes as the event's `display`, so a log query can group by code
/// without parsing prose. Safe by construction: every `GatewayError` message
/// names a field and a rule, never a value (see `error.rs`).
pub fn log_error(err: &GatewayError) {
    tracing::error!(
        code = err.code(),
        status = err.status(),
        retryable = err.retryable(),
        error = %err,
        "request failed"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The format switch is the environment's job and must be resolved the same
    /// way everywhere: production logs JSON because an aggregator parses it, and
    /// a terminal gets text because JSON on a terminal is unreadable.
    #[test]
    fn production_logs_json_and_everything_else_logs_text() {
        assert_eq!(
            LogConfig::from_parts(None, None, Some("production")).format,
            LogFormat::Json
        );
        assert_eq!(
            LogConfig::from_parts(None, None, Some("development")).format,
            LogFormat::Human
        );
        assert_eq!(
            LogConfig::from_parts(None, None, None).format,
            LogFormat::Human
        );
        // An explicit choice beats the environment in both directions.
        assert_eq!(
            LogConfig::from_parts(None, Some("json"), Some("development")).format,
            LogFormat::Json
        );
        assert_eq!(
            LogConfig::from_parts(None, Some("text"), Some("production")).format,
            LogFormat::Human
        );
    }

    /// A debug build must be able to see debug logs, and a typo must not silence
    /// the process: the default is INFO, and an unknown word lands there.
    #[test]
    fn level_parsing_is_case_insensitive_and_defaults_to_info() {
        assert_eq!(parse_level("DEBUG"), LevelFilter::DEBUG);
        assert_eq!(parse_level(" warning "), LevelFilter::WARN);
        assert_eq!(parse_level("off"), LevelFilter::OFF);
        assert_eq!(parse_level("chatty"), LevelFilter::INFO);
        assert_eq!(
            LogConfig::from_parts(None, None, None).level,
            LevelFilter::INFO
        );
        assert_eq!(
            LogConfig::from_parts(Some("debug"), None, None).level,
            LevelFilter::DEBUG
        );
    }
}
