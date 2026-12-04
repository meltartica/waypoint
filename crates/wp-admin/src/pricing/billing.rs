//! Costing one request from a resolved price.
//!
//! Ported from `computeCost` in `apps/api/src/services/pricing.ts`.
//!
//! ## A missing price is never guessed
//!
//! No price row means `cost: 0` **and** `unpriced: true`. Aggregates then sum real
//! prices only, and the dashboard can say "12 requests could not be priced" instead
//! of showing a $0.00 that reads as free. Estimating from a similar model would be a
//! number nobody can reconcile against an invoice.
//!
//! ## Cached tokens are billed once, not twice
//!
//! The OpenAI family reports `input_tokens` **including** cached tokens, while the
//! Anthropic family excludes them. Adding the cache rate on top without subtracting
//! the cached part therefore charges that portion twice, so
//! [`cache_inside_input`] decides which arithmetic applies. The set is ported
//! verbatim — `Codex` is *not* in it, exactly as in the TypeScript, and adding it is
//! a pricing decision for the owner of this module rather than a tidy-up.

use wp_types::ProviderName;

use super::PriceRow;

/// Providers whose reported input tokens **already include** cached tokens.
///
/// Verbatim from `CACHE_INSIDE_INPUT` in `pricing.ts`. Anything not listed here
/// (Anthropic, Google, and Codex) reports cache reads separately, so its input
/// tokens are billed as given.
pub const CACHE_INSIDE_INPUT: [ProviderName; 8] = [
    ProviderName::Openai,
    ProviderName::Deepseek,
    ProviderName::Groq,
    ProviderName::Mistral,
    ProviderName::XiaomiMimo,
    ProviderName::OpencodeZen,
    ProviderName::OpencodeGo,
    ProviderName::GithubCopilot,
];

/// Whether `provider` bills cached tokens inside its input count.
pub fn cache_inside_input(provider: ProviderName) -> bool {
    CACHE_INSIDE_INPUT.contains(&provider)
}

/// The token counts a request reported.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UsageCounters {
    /// Prompt tokens as the provider reported them.
    pub input_tokens: u32,
    /// Completion tokens.
    pub output_tokens: u32,
    /// Prompt tokens the provider served from its own cache.
    pub cache_read_tokens: u32,
    /// Prompt tokens written to the provider's cache.
    pub cache_write_tokens: u32,
}

impl UsageCounters {
    /// A request with no cache accounting, which is what most providers report.
    pub fn new(input_tokens: u32, output_tokens: u32) -> Self {
        Self {
            input_tokens,
            output_tokens,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
        }
    }

    /// The same counters with cache reads and writes attached.
    pub fn with_cache(mut self, cache_read_tokens: u32, cache_write_tokens: u32) -> Self {
        self.cache_read_tokens = cache_read_tokens;
        self.cache_write_tokens = cache_write_tokens;
        self
    }
}

/// What a request cost, and whether that number is real.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Cost {
    /// USD.
    pub cost: f64,
    /// True when no catalog price matched, so `cost` is 0 rather than an estimate.
    pub unpriced: bool,
}

impl Cost {
    /// Nothing was billed because nothing could be priced.
    pub const UNPRICED: Self = Self {
        cost: 0.0,
        unpriced: true,
    };
}

/// Cost one request, in USD.
///
/// Prices are per **one million** tokens, so the whole expression is divided once at
/// the end; dividing each term accumulates rounding on a number that ends up
/// compared against a spend cap.
pub fn compute_cost(
    price: Option<&PriceRow>,
    provider: ProviderName,
    usage: &UsageCounters,
) -> Cost {
    let Some(price) = price else {
        return Cost::UNPRICED;
    };
    let cache_read = f64::from(usage.cache_read_tokens);
    let cache_write = f64::from(usage.cache_write_tokens);
    let billed_input = if cache_inside_input(provider) {
        // Subtracted, and floored at zero: a provider that reports more cache reads
        // than prompt tokens must not produce a negative charge.
        f64::from(usage.input_tokens) - cache_read
    } else {
        f64::from(usage.input_tokens)
    }
    .max(0.0);

    let cost = (billed_input * price.input
        + f64::from(usage.output_tokens) * price.output
        + cache_read * price.cache_read
        + cache_write * price.cache_write)
        / 1_000_000.0;

    Cost {
        cost,
        unpriced: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn price() -> PriceRow {
        PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0).with_cache_prices(1.25, 5.0)
    }

    fn assert_close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-12,
            "expected {expected}, got {actual}"
        );
    }

    /// No price means cost 0 **and** the unpriced flag, never an estimate. The flag
    /// is what stops a Cost total from reading as exact when part of it is unknown.
    #[test]
    fn a_missing_price_is_zero_and_flagged_rather_than_estimated() {
        let cost = compute_cost(None, ProviderName::Openai, &UsageCounters::new(1_000, 500));
        assert_eq!(cost, Cost::UNPRICED);
        assert_eq!(cost.cost, 0.0);
        assert!(cost.unpriced);
    }

    /// The OpenAI family reports cache reads **inside** input tokens, so the cached
    /// portion must be taken out before the input rate is applied or it is billed
    /// twice: once at the input rate and once at the cache rate.
    #[test]
    fn cache_tokens_are_not_billed_twice_for_the_openai_family() {
        let usage = UsageCounters::new(1_000_000, 0).with_cache(400_000, 0);
        let cost = compute_cost(Some(&price()), ProviderName::Openai, &usage);
        assert!(!cost.unpriced);
        // 600k input at $2.5/M = $1.50, plus 400k cache-read at $1.25/M = $0.50.
        assert_close(cost.cost, 1.5 + 0.5);

        // A provider that reports cache reads separately bills its input as given.
        let separate = compute_cost(Some(&price()), ProviderName::Anthropic, &usage);
        assert_close(separate.cost, 2.5 + 0.5);
    }

    /// A provider that claims more cache reads than prompt tokens must cost zero on
    /// the input line, not a negative charge that credits the caller.
    #[test]
    fn a_negative_input_charge_is_floored_at_zero() {
        let usage = UsageCounters::new(10, 0).with_cache(1_000, 0);
        let cost = compute_cost(Some(&price()), ProviderName::Openai, &usage);
        assert_close(cost.cost, 1_000.0 * 1.25 / 1_000_000.0);
        assert!(cost.cost >= 0.0);
    }

    /// A free model costs zero and is **not** unpriced: the distinction is what lets
    /// a usage report say "free" instead of "unknown".
    #[test]
    fn a_free_model_costs_zero_and_is_priced() {
        let free = PriceRow::priced("openai", "space-bunny-free", "Space Bunny", 0.0, 0.0);
        let cost = compute_cost(Some(&free), ProviderName::Openai, &UsageCounters::new(9_000, 4_000));
        assert_eq!(cost.cost, 0.0);
        assert!(!cost.unpriced);
    }
}
