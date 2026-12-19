//! The models.dev snapshot, refreshed on a timer.
//!
//! The interval is `prices.syncIntervalHours`, and `0` means **disabled**: nothing is
//! fetched and nothing is even called. That distinction is the setting's whole point
//! (AGENTS.md §8), so it is checked by the shared staleness rule rather than restated
//! here — [`refresh_if_stale`] answers [`Refresh::Disabled`] and this module reports it.
//!
//! ## The timer and the interval are two decisions
//!
//! The timer fires every thirty minutes; whether that tick does any work is the
//! operator's interval. Firing rarely (say, once a day) would make a 24-hour interval
//! up to 48 hours late, and firing every tick would be a fetch storm against a public
//! endpoint. The TypeScript settled on the same split.
//!
//! ## A failed refresh is not a lost snapshot
//!
//! Nothing is written until a payload parsed, and the write is one transaction, so a
//! failure leaves the previous snapshot exactly as it was. Prices going stale is a
//! delayed cost; prices going *empty* would make every model unroutable, because a model
//! with no price row is a model the catalogue cannot name (AGENTS.md §11 trap 5).

use chrono::NaiveDateTime;
use wp_admin::pricing::{refresh_if_stale, ParsedCatalog, PriceRow, Refresh};

use crate::state::AppState;
use crate::wiring::price_store;

/// The registry's default for `prices.syncIntervalHours`.
pub const DEFAULT_INTERVAL_HOURS: f64 = 24.0;

/// The setting the interval comes from.
pub const SETTING: &str = "prices.syncIntervalHours";

/// What one check did.
#[derive(Debug, Clone, PartialEq)]
pub enum Tick {
    /// `prices.syncIntervalHours = 0`: nothing was fetched, by instruction.
    Disabled,
    /// The snapshot is younger than the interval.
    NotDue {
        /// Its age in hours, or `None` when there is no snapshot at all — which the
        /// shared rule counts as **due**, never as fresh.
        age_hours: Option<f64>,
    },
    /// A payload arrived, parsed, and was written.
    Refreshed {
        /// Rows the payload produced.
        rows: usize,
        /// Rows the upsert touched.
        upserted: usize,
    },
    /// Something went wrong, and the previous snapshot is untouched.
    Failed(String),
}

impl Tick {
    /// One line for the boot log.
    pub fn message(&self) -> String {
        match self {
            Self::Disabled => "disabled: prices.syncIntervalHours is 0".to_owned(),
            Self::NotDue { age_hours } => match age_hours {
                Some(hours) => format!("not due; the snapshot is {hours:.1} hours old"),
                None => "not due; no snapshot has ever been stored".to_owned(),
            },
            Self::Refreshed { rows, upserted } => {
                format!("refreshed {upserted} of {rows} rows")
            }
            Self::Failed(why) => format!("failed: {why}"),
        }
    }

    /// True when the snapshot was rewritten.
    pub fn wrote_something(&self) -> bool {
        matches!(self, Self::Refreshed { upserted, .. } if *upserted > 0)
    }
}

/// One check: read the interval, read the snapshot's age, and refresh when due.
pub async fn tick(state: &AppState) -> Tick {
    let hours = state
        .settings()
        .number(SETTING)
        .unwrap_or(DEFAULT_INTERVAL_HOURS);
    let last = match price_store::last_synced(&state.infra.pool).await {
        Ok(last) => last,
        Err(err) => return Tick::Failed(err),
    };
    let now = super::now(state);
    let source = state.admin.catalog.as_ref();
    match refresh_if_stale(source, hours, last, now).await {
        Ok(Refresh::Disabled) => Tick::Disabled,
        Ok(Refresh::NotDue { age_hours }) => Tick::NotDue { age_hours },
        Ok(Refresh::Refreshed(catalog)) => write(state, now, &catalog).await,
        Err(err) => Tick::Failed(err.to_string()),
    }
}

/// Write one parsed payload at `at`.
async fn write(state: &AppState, at: NaiveDateTime, catalog: &ParsedCatalog) -> Tick {
    let rows: &[PriceRow] = &catalog.rows;
    match price_store::write(&state.infra.pool, rows, at).await {
        Ok(upserted) => {
            state.admin.prices.invalidate().await;
            Tick::Refreshed {
                rows: rows.len(),
                upserted,
            }
        }
        Err(err) => Tick::Failed(err),
    }
}

#[cfg(test)]
mod tests;
