//! The headline totals, and the one number that needs its bias stated.
//!
//! Ported from the totals block of `apps/api/src/services/analytics.ts`.
//!
//! ## Why cache tokens are not in `tokens`
//!
//! They are **prompt tokens the provider served cheaply**, not extra tokens. Adding them
//! to `tokens` would double-count every OpenAI-family request, whose reported
//! `input_tokens` already includes the cached portion. So they are carried beside the
//! headline and the UI shows them as a share.
//!
//! ## `cache_read_share` has a direction, and it is stated
//!
//! `cache_read / (input + cache_read)`. For providers whose `input_tokens` **already
//! contains** cached tokens (the OpenAI family, per `pricing::billing::CACHE_INSIDE_INPUT`)
//! the denominator double-counts the cached part, so the share is **understated**. For
//! Anthropic-style providers, whose input excludes cache reads, it is exact. It is a
//! trend indicator, never an accounting figure, and a total that hid the distinction would
//! invite someone to reconcile an invoice against it.

use super::UsageAggregate;

/// The headline totals for one window.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Totals {
    /// Cost in USD. Requests with no catalog price contribute 0.
    pub cost: f64,
    /// Requests counted.
    pub requests: u64,
    /// `input + output` only. Cache tokens are NOT included; see the module doc.
    pub tokens: u64,
    /// How many requests could not be priced, so `cost` may be too low.
    pub unpriced: u64,
    /// Cache-read tokens, reported separately.
    pub cache_read_tokens: u64,
    /// Cache-write tokens, reported separately.
    pub cache_write_tokens: u64,
    /// Cache reads as a share of prompt tokens, biased as documented.
    pub cache_read_share: f64,
}

/// Build the headline totals from one aggregate.
pub fn totals(aggregate: &UsageAggregate, unpriced: u64) -> Totals {
    Totals {
        cost: aggregate.cost,
        requests: aggregate.requests,
        // Input + output, and nothing else.
        tokens: aggregate.input.saturating_add(aggregate.output),
        unpriced,
        cache_read_tokens: aggregate.cache_read,
        cache_write_tokens: aggregate.cache_write,
        cache_read_share: cache_read_share(aggregate.cache_read, aggregate.input),
    }
}

/// `cache_read / (input + cache_read)`.
///
/// Zero prompt tokens is zero share, not a division by zero and not 100%: a range with no
/// traffic must not claim the cache answered everything.
pub fn cache_read_share(cache_read: u64, input: u64) -> f64 {
    let prompt = input.saturating_add(cache_read);
    if prompt == 0 {
        return 0.0;
    }
    cache_read as f64 / prompt as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aggregate() -> UsageAggregate {
        UsageAggregate {
            requests: 7,
            input: 1_000,
            cache_read: 400,
            cache_write: 100,
            output: 250,
            cost: 0.75,
        }
    }

    /// **The invariant.** `tokens` is input + output. Cache tokens are carried beside it,
    /// because folding them in double-counts the OpenAI family whose input already
    /// includes them.
    #[test]
    fn cache_tokens_are_reported_beside_the_headline_not_inside_it() {
        let totals = totals(&aggregate(), 2);
        assert_eq!(totals.tokens, 1_250, "input + output only");
        assert_eq!(totals.cache_read_tokens, 400);
        assert_eq!(totals.cache_write_tokens, 100);
        assert_eq!(totals.unpriced, 2, "a low cost must say why it may be low");
        assert_ne!(totals.tokens, 1_250 + 400 + 100);
        assert!((totals.cost - 0.75).abs() < 1e-12);
        assert_eq!(totals.requests, 7);
    }

    /// The share's denominator is `input + cache_read`, and an empty range is zero rather
    /// than 100% or a division by zero.
    #[test]
    fn the_cache_share_is_a_fraction_of_prompt_tokens() {
        assert!((cache_read_share(400, 1_000) - 400.0 / 1_400.0).abs() < 1e-12);
        assert_eq!(cache_read_share(0, 1_000), 0.0);
        assert_eq!(cache_read_share(0, 0), 0.0);
        assert_eq!(cache_read_share(50, 50), 0.5);
        // A fully cached prompt is 100%, which is a real state, not an error.
        assert_eq!(cache_read_share(100, 0), 1.0);
    }

    /// Saturating arithmetic: two counters at the type's ceiling merge to the ceiling
    /// instead of wrapping to a small number.
    #[test]
    fn counters_saturate_rather_than_wrap() {
        let huge = UsageAggregate {
            input: u64::MAX,
            output: u64::MAX,
            ..UsageAggregate::zero()
        };
        let totals = totals(&huge, 0);
        assert_eq!(totals.tokens, u64::MAX);
    }
}
