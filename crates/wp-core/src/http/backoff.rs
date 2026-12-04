//! Exponential backoff with jitter, and cancellation that wins.
//!
//! Ported from `packages/utils/src/exponential-backoff.ts`. The rule that matters:
//!
//! > Retrying is the right answer to a provider failing and the wrong answer to a
//! > client hanging up.
//!
//! Without the cancellation check, one cancelled request still paid every retry's
//! sleep plus another attempt per account — so cancelling made the load *worse*
//! than letting it run. A cancellation is therefore final: no further attempt and
//! no sleep.
//!
//! ## Why jitter is not optional in production
//!
//! `factor` makes every client in a fleet fail at the same point, and without
//! jitter they all retry at the same instant. Jitter here is a *downward* skew
//! (`0.5 … 1.0` of the computed delay), which is what the ported code did: it
//! never waits longer than the exponential value, and a thundering herd is spread
//! over the second half of each interval.

use std::future::Future;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

/// How a retry loop behaves. Defaults match the TS `DEFAULT_OPTIONS`.
#[derive(Debug, Clone)]
pub struct BackoffOptions {
    /// Retries **after** the first attempt, so the total is `max_retries + 1`.
    pub max_retries: u32,
    /// The first wait. Doubled (or `factor`-ed) per attempt.
    pub base_delay: Duration,
    /// Ceiling after jitter. A `base_delay` above this is clamped down.
    pub max_delay: Duration,
    /// Growth per attempt. 2.0 is doubling.
    pub factor: f64,
    /// Skew each delay into `0.5 … 1.0` of its value.
    pub jitter: bool,
    /// The caller's connection, as a cancel token. `None` means "never cancelled",
    /// which is only correct for a background task with no caller.
    pub cancel: Option<CancellationToken>,
}

impl Default for BackoffOptions {
    fn default() -> Self {
        Self {
            max_retries: 3,
            base_delay: Duration::from_millis(1_000),
            max_delay: Duration::from_secs(30),
            factor: 2.0,
            jitter: true,
            cancel: None,
        }
    }
}

impl BackoffOptions {
    /// Defaults, spelled out. `BackoffOptions::new().max_retries(0)` is the
    /// readable way to say "no retries" without naming every other field.
    pub fn new() -> Self {
        Self::default()
    }
}

/// The wait after `attempt` (0-based). Jitter is applied first and the ceiling
/// second, exactly as the ported code ordered it.
pub fn attempt_delay(opts: &BackoffOptions, attempt: u32) -> Duration {
    let grown = opts.base_delay.as_secs_f64() * opts.factor.powi(attempt as i32);
    let jittered = if opts.jitter {
        grown * (0.5 + rand::random::<f64>() * 0.5)
    } else {
        grown
    };
    let capped = jittered.min(opts.max_delay.as_secs_f64());
    Duration::from_secs_f64(capped.max(0.0))
}

/// Run `operation` with backoff, returning the first success or the last error.
///
/// The first attempt always runs, and cancellation is only observed after a
/// failure — the same order as the ported loop. That order is deliberate: a
/// cancelled request that has not failed has nothing to return, and inventing an
/// error type here would push the decision onto every caller.
pub async fn with_backoff<T, E, F, Fut>(opts: &BackoffOptions, mut operation: F) -> Result<T, E>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    for attempt in 0..=opts.max_retries {
        match operation().await {
            Ok(value) => return Ok(value),
            Err(error) => {
                let cancelled = opts
                    .cancel
                    .as_ref()
                    .is_some_and(CancellationToken::is_cancelled);
                if cancelled || attempt == opts.max_retries {
                    return Err(error);
                }
                let delay = attempt_delay(opts, attempt);
                match &opts.cancel {
                    Some(token) => {
                        tokio::select! {
                            () = tokio::time::sleep(delay) => {}
                            () = token.cancelled() => return Err(error),
                        }
                    }
                    None => tokio::time::sleep(delay).await,
                }
            }
        }
    }
    unreachable!("the final attempt always returns")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    fn fast(jitter: bool) -> BackoffOptions {
        BackoffOptions {
            max_retries: 3,
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(4),
            factor: 2.0,
            jitter,
            cancel: None,
        }
    }

    /// `max_retries` counts retries, not attempts. Reading it as attempts silently
    /// removes one try from every call site that tuned it.
    #[tokio::test(start_paused = true)]
    async fn max_retries_is_retries_after_the_first_attempt() {
        let attempts = Rc::new(Cell::new(0u32));
        let counter = Rc::clone(&attempts);
        let result: Result<(), &'static str> = with_backoff(&fast(false), move || {
            let counter = Rc::clone(&counter);
            async move {
                counter.set(counter.get() + 1);
                Err("upstream 503")
            }
        })
        .await;
        assert_eq!(result, Err("upstream 503"));
        assert_eq!(attempts.get(), 4, "1 initial attempt + 3 retries");
    }

    /// A success stops the loop: retrying an answered request would bill it twice.
    #[tokio::test(start_paused = true)]
    async fn a_success_is_returned_without_another_attempt() {
        let attempts = Rc::new(Cell::new(0u32));
        let counter = Rc::clone(&attempts);
        let result: Result<u8, &'static str> = with_backoff(&fast(false), move || {
            let counter = Rc::clone(&counter);
            async move {
                counter.set(counter.get() + 1);
                Ok(7)
            }
        })
        .await;
        assert_eq!(result, Ok(7));
        assert_eq!(attempts.get(), 1);
    }

    /// **The invariant.** A cancelled request stops immediately: no sleep, no
    /// further attempt, and the original error comes back so the caller recognises
    /// the abort. One cancelled request that kept retrying cost every retry's sleep
    /// plus an attempt per account, which made cancelling worse than letting it run.
    #[tokio::test(start_paused = true)]
    async fn cancellation_is_final_and_returns_the_last_error() {
        let token = CancellationToken::new();
        let attempts = Rc::new(Cell::new(0u32));
        let counter = Rc::clone(&attempts);
        let opts = BackoffOptions {
            cancel: Some(token.clone()),
            ..fast(false)
        };
        let result: Result<(), &'static str> = with_backoff(&opts, move || {
            let counter = Rc::clone(&counter);
            let trap = token.clone();
            async move {
                counter.set(counter.get() + 1);
                trap.cancel(); // the client hangs up during the first attempt
                Err("client_abort")
            }
        })
        .await;
        assert_eq!(result, Err("client_abort"));
        assert_eq!(attempts.get(), 1, "a cancellation must not retry");
    }

    /// Jitter skews downward into `0.5 … 1.0` and the ceiling is applied after,
    /// so no wait exceeds `max_delay`. A jitter above 1.0 would push past the
    /// configured ceiling and make the cap decorative.
    #[test]
    fn jitter_stays_between_half_and_the_full_delay_and_the_cap_wins() {
        let opts = BackoffOptions {
            max_retries: 3,
            base_delay: Duration::from_millis(100),
            max_delay: Duration::from_secs(10),
            factor: 2.0,
            jitter: true,
            cancel: None,
        };
        for _ in 0..200 {
            let first = attempt_delay(&opts, 0);
            assert!(first >= Duration::from_millis(50), "{first:?}");
            assert!(first <= Duration::from_millis(100), "{first:?}");
        }
        let capped = BackoffOptions {
            max_retries: 3,
            base_delay: Duration::from_secs(10),
            max_delay: Duration::from_secs(30),
            factor: 10.0,
            jitter: false,
            cancel: None,
        };
        // 10s * 10^2 = 1000s, clamped to the 30s ceiling.
        assert_eq!(attempt_delay(&capped, 0), Duration::from_secs(10));
        assert_eq!(attempt_delay(&capped, 2), Duration::from_secs(30));
    }
}
