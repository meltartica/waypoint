//! One page of the request log: what each row shows, and the two numbers derived for it.
//!
//! Ported from `getRequestsPage` in `apps/api/src/services/analytics.ts`.
//!
//! ## `tokens_per_second` is measured over the WHOLE request
//!
//! `output_tokens / latency_ms`, deliberately not over the post-first-token window. That
//! window can be tens of milliseconds — the visible text arrives in a burst after a long
//! silent reasoning phase — while `output_tokens` also counts the tokens produced during
//! that silence. Dividing by the short window produced absurd figures (~1857 tok/s
//! measured for a short reply). The wait before the first token is reported separately as
//! `ttft_ms`, which is where a reader should look for "why did this feel slow".
//!
//! ## A row written before `status_code` existed still gets one
//!
//! Old rows carry only the `status` string. Deriving the code here means the log never
//! shows a blank where a status belongs, and every client agrees on the mapping.
//!
//! ## The display name is optional and the model id is not
//!
//! A model with no price row has no name; the row still shows its id. Renaming is not
//! this module's job — `analytics` only attaches what the catalog already knows.

use chrono::NaiveDateTime;
use std::collections::BTreeMap;
use wp_types::ProviderName;

use crate::pricing::{billing_provider, PriceRow};

/// The projection of a `requests` row the log page shows.
///
/// A purpose-built projection rather than [`wp_db::models::request::RequestRow`]: the page
/// needs fifteen columns of that row's twenty-seven, and a struct that forced a caller to
/// spell out the other twelve would break whenever a column was added.
#[derive(Debug, Clone, PartialEq)]
pub struct RequestItem {
    /// Row id.
    pub id: String,
    /// Which provider served it, exactly as the column recorded it.
    ///
    /// A string rather than [`ProviderName`]: this is log data, and a row written by an
    /// older build or edited by hand must still be readable. Parsing it is what may fail,
    /// and a failed parse costs a display name, not the row.
    pub provider: String,
    /// The model that actually ran.
    pub model: String,
    /// Prompt tokens.
    pub input_tokens: u32,
    /// Completion tokens.
    pub output_tokens: u32,
    /// Cache-read tokens.
    pub cache_read_tokens: u32,
    /// Cache-write tokens.
    pub cache_write_tokens: u32,
    /// Cost in USD.
    pub cost: f64,
    /// True when no catalog price matched.
    pub unpriced: bool,
    /// Total wall time.
    pub latency_ms: u32,
    /// Time to first visible token; `None` for a buffered call.
    pub ttft_ms: Option<u32>,
    /// The stored status string.
    pub status: String,
    /// The stored status code, when the row has one.
    pub status_code: Option<u16>,
    /// The key's display prefix, never the key.
    pub gateway_key_prefix: Option<String>,
    /// Client address.
    pub client_ip: Option<String>,
    /// Client `User-Agent`.
    pub user_agent: Option<String>,
    /// When it happened.
    pub timestamp: NaiveDateTime,
}

/// One rendered row.
#[derive(Debug, Clone, PartialEq)]
pub struct LoggedRequest {
    /// Row id.
    pub id: String,
    /// Which provider served it, exactly as the column recorded it.
    ///
    /// A string rather than [`ProviderName`]: this is log data, and a row written by an
    /// older build or edited by hand must still be readable. Parsing it is what may fail,
    /// and a failed parse costs a display name, not the row.
    pub provider: String,
    /// The model that ran.
    pub model: String,
    /// models.dev display name, when the catalog knows the model.
    pub name: Option<String>,
    /// Prompt tokens.
    pub input_tokens: u32,
    /// Completion tokens.
    pub output_tokens: u32,
    /// Cache-read tokens.
    pub cache_read_tokens: u32,
    /// Cache-write tokens.
    pub cache_write_tokens: u32,
    /// Cost in USD.
    pub cost: f64,
    /// True when no catalog price matched.
    pub unpriced: bool,
    /// Total wall time.
    pub latency_ms: u32,
    /// Time to first token.
    pub ttft_ms: Option<u32>,
    /// Throughput over the whole request, or `None` when there is nothing to divide.
    pub tokens_per_second: Option<f64>,
    /// The stored status string.
    pub status: String,
    /// The status the caller saw, derived when the row predates the column.
    pub status_code: u16,
    /// The key's display prefix.
    pub gateway_key_prefix: Option<String>,
    /// Client address.
    pub client_ip: Option<String>,
    /// Client `User-Agent`.
    pub user_agent: Option<String>,
    /// When it happened.
    pub timestamp: NaiveDateTime,
}

/// The most rows `total` counts exactly. A wider range stops at this cap and says so
/// (`total_capped`) instead of counting every matching row on every page request; the UI
/// renders it as `10,000+`.
pub const TOTAL_CAP: u64 = 10_000;

/// One page of the log.
#[derive(Debug, Clone, PartialEq)]
pub struct RequestPage {
    /// The rows, newest first.
    pub items: Vec<LoggedRequest>,
    /// The total number of matching rows, capped at [`TOTAL_CAP`].
    pub total: u64,
    /// True when the range holds at least [`TOTAL_CAP`] rows, so `total` is a lower bound.
    pub total_capped: bool,
    /// Which page this is, 1-based. Cursor pages report 1; clients track their own index.
    pub page: u32,
    /// How many rows a page holds.
    pub page_size: u32,
    /// Opaque token for the next (older) page, when one exists.
    pub next_cursor: Option<String>,
    /// Opaque token for the previous (newer) page, when one exists.
    pub prev_cursor: Option<String>,
}

/// The paging metadata a route has already resolved for [`shape_page`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PageMeta {
    /// Matching rows in range, capped at [`TOTAL_CAP`].
    pub total: u64,
    /// Whether the range count stopped at [`TOTAL_CAP`].
    pub total_capped: bool,
    /// Legacy 1-based page label.
    pub page: u32,
    /// Requested page length.
    pub page_size: u32,
    /// Token for the next (older) page.
    pub next_cursor: Option<String>,
    /// Token for the previous (newer) page.
    pub prev_cursor: Option<String>,
}

impl RequestPage {
    /// The number of rows in this page.
    pub fn len(&self) -> usize {
        self.items.len()
    }

    /// True when the page holds nothing — which is a valid answer, not an error.
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

/// Display names, keyed the way the price snapshot is: `billing id : model`.
///
/// Built once per page request, because the alternative is a lookup per row and the page
/// is where a per-row query is most obviously wrong.
#[derive(Debug, Clone, Default)]
pub struct NameIndex {
    names: BTreeMap<String, String>,
}

impl NameIndex {
    /// Build from the price snapshot.
    pub fn from_prices(prices: &[PriceRow]) -> Self {
        let names = prices
            .iter()
            .filter_map(|row| {
                let name = row.display_name()?;
                Some((key(row.billing.as_str(), &row.model), name.to_owned()))
            })
            .collect();
        Self { names }
    }

    /// The display name for a provider's model, when the snapshot knows it.
    ///
    /// A provider with no billing id has no name: the TS used `PROVIDER_MAP` and returned
    /// null rather than falling back to the adapter id, so a `deepseek_web` row shows its
    /// id and no invented name.
    pub fn lookup(&self, provider: ProviderName, model: &str) -> Option<&str> {
        let billing = billing_provider(provider)?;
        self.names.get(&key(billing, model)).map(String::as_str)
    }

    /// How many names are indexed.
    pub fn len(&self) -> usize {
        self.names.len()
    }

    /// True when nothing is indexed.
    pub fn is_empty(&self) -> bool {
        self.names.is_empty()
    }
}

/// `billing:model`, one definition so a name cannot be indexed under one spelling and
/// looked up under another.
fn key(billing: &str, model: &str) -> String {
    format!("{billing}:{model}")
}

/// Tokens per second over the whole request.
///
/// `None` when there is no output or no measured time: a zero-duration request would
/// otherwise report an infinite rate, which reads as a measurement.
pub fn tokens_per_second(output_tokens: u32, latency_ms: u32) -> Option<f64> {
    if latency_ms == 0 || output_tokens == 0 {
        return None;
    }
    Some(f64::from(output_tokens) / (f64::from(latency_ms) / 1_000.0))
}

/// The status code a row reports.
///
/// A stored code always wins — it is what the caller actually saw. A row from before the
/// column existed derives one from the status string, so the log never shows a blank.
pub fn status_code_of(status: &str, stored: Option<u16>) -> u16 {
    if let Some(code) = stored {
        return code;
    }
    match status {
        "success" => 200,
        "rate_limited" => 429,
        // The TS answered 500 here rather than 502: a `failed` row predating the column
        // cannot say whether the failure was upstream or internal, and 500 is the honest
        // "something went wrong" for that row.
        _ => 500,
    }
}

/// Shape one page of rows.
///
/// The page is already sliced by the query, so this only renders: names attached,
/// throughput derived, status codes normalised, and paging metadata copied through.
pub fn shape_page(items: &[RequestItem], names: &NameIndex, meta: PageMeta) -> RequestPage {
    RequestPage {
        items: items
            .iter()
            .map(|item| LoggedRequest {
                id: item.id.clone(),
                provider: item.provider.clone(),
                model: item.model.clone(),
                // A provider id this build does not recognise costs the display name only:
                // the row is still the record of a request that happened.
                name: item
                    .provider
                    .parse::<ProviderName>()
                    .ok()
                    .and_then(|provider| names.lookup(provider, &item.model))
                    .map(str::to_owned),
                input_tokens: item.input_tokens,
                output_tokens: item.output_tokens,
                cache_read_tokens: item.cache_read_tokens,
                cache_write_tokens: item.cache_write_tokens,
                cost: item.cost,
                unpriced: item.unpriced,
                latency_ms: item.latency_ms,
                ttft_ms: item.ttft_ms,
                tokens_per_second: tokens_per_second(item.output_tokens, item.latency_ms),
                status: item.status.clone(),
                status_code: status_code_of(&item.status, item.status_code),
                gateway_key_prefix: item.gateway_key_prefix.clone(),
                client_ip: item.client_ip.clone(),
                user_agent: item.user_agent.clone(),
                timestamp: item.timestamp,
            })
            .collect(),
        total: meta.total,
        total_capped: meta.total_capped,
        page: meta.page,
        page_size: meta.page_size,
        next_cursor: meta.next_cursor,
        prev_cursor: meta.prev_cursor,
    }
}

mod cursor;
#[cfg(test)]
mod tests;

pub use cursor::{Cursor, CursorDirection};
