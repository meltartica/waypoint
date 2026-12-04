//! Tests for the quota page: card orchestration and the usage table.

use super::*;
use chrono::NaiveDate;
use futures::future::BoxFuture;
use std::cell::Cell;
use crate::quota::payload::parse_reading;

fn at() -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
}

struct CountingReader {
    calls: Cell<usize>,
    payload: serde_json::Value,
}

impl CountingReader {
    fn new(payload: serde_json::Value) -> Self {
        Self {
            calls: Cell::new(0),
            payload,
        }
    }
}

impl QuotaReader for CountingReader {
    fn read(
        &self,
        _provider: ProviderName,
        _account: &MeterAccount<'_>,
    ) -> BoxFuture<'_, Result<Value, QuotaError>> {
        self.calls.set(self.calls.get() + 1);
        let payload = self.payload.clone();
        Box::pin(async move { Ok(payload) })
    }
}

struct FailingReader;

impl QuotaReader for FailingReader {
    fn read(
        &self,
        _provider: ProviderName,
        _account: &MeterAccount<'_>,
    ) -> BoxFuture<'_, Result<Value, QuotaError>> {
        Box::pin(async move {
            Err(QuotaError::new(
                "OpenCode rejected the stored credentials (401). The session has most likely expired.",
            ))
        })
    }
}

fn account<'a>(id: &'a str, provider: ProviderName) -> QuotaAccount<'a> {
    QuotaAccount {
        id,
        provider,
        nickname: None,
        meter: MeterAccount {
            access_token: Some("token"),
            session_cookie: None,
            org_id: None,
        },
    }
}

/// A provider with no meter is never asked, and says why. Reading it would produce a
/// permanent "unavailable" card and an outbound call that could only fail.
#[tokio::test]
async fn a_provider_without_a_meter_is_not_read() {
    let reader = CountingReader::new(serde_json::json!({}));
    let accounts = [
        account("a1", ProviderName::Openai),
        account("a2", ProviderName::OpencodeZen),
    ];
    let cards = account_quotas(&accounts, &reader, at()).await;
    assert_eq!(reader.calls.get(), 0);
    assert_eq!(cards.len(), 2);
    assert!(cards.iter().all(|card| card.status == QuotaStatus::Unavailable));
    assert!(cards[0].reason.as_deref().unwrap_or("").contains("balance"));
    assert!(cards[1].reason.as_deref().unwrap_or("").contains("pay-as-you-go"));
}

/// One failing provider cannot blank the page: the failure becomes a card reason and
/// the next account still resolves.
#[tokio::test]
async fn one_unreadable_provider_does_not_blank_the_page() {
    let accounts = [
        account("a1", ProviderName::OpencodeGo),
        account("a2", ProviderName::Codex),
    ];
    let cards = account_quotas(&accounts, &FailingReader, at()).await;
    assert_eq!(cards.len(), 2);
    assert!(cards[0].reason.as_deref().unwrap_or("").contains("401"));
    assert_eq!(cards[0].status, QuotaStatus::Unavailable);

    // And a good payload becomes an ok card with its windows.
    let payload = serde_json::json!({
        "plan_type": "plus",
        "rate_limit": {"primary_window": {"used_percent": 10}}
    });
    let reader = CountingReader::new(payload);
    let cards = account_quotas(&accounts, &reader, at()).await;
    assert_eq!(reader.calls.get(), 2);
    assert_eq!(cards[1].status, QuotaStatus::Ok);
    assert_eq!(cards[1].windows.len(), 1);
    assert_eq!(cards[1].plan.as_deref(), Some("ChatGPT plus"));
    assert_eq!(cards[1].fetched_at, at());
    assert!(parse_reading(ProviderName::Codex, &serde_json::json!({}), at()).is_err());
}

/// A configured provider with no traffic keeps a zero row, and the order is
/// most-expensive first with untouched providers last.
#[test]
fn an_unused_provider_is_listed_with_zeros() {
    let totals = [
        ProviderTotals {
            provider: ProviderName::Openai,
            requests: 10,
            input_tokens: 1_000,
            output_tokens: 500,
            cache_read_tokens: 200,
            cache_write_tokens: 0,
            cost: 1.5,
            unpriced_requests: 1,
        },
        ProviderTotals {
            provider: ProviderName::Anthropic,
            requests: 4,
            input_tokens: 100,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost: 0.25,
            unpriced_requests: 0,
        },
    ];
    let rows = provider_usage(&totals, &[ProviderName::Groq, ProviderName::Openai]);
    let order: Vec<&str> = rows.iter().map(|row| row.provider.as_str()).collect();
    assert_eq!(order, vec!["openai", "anthropic", "groq"]);
    assert_eq!(rows[0].requests, 10);
    assert_eq!(rows[0].unpriced_requests, 1);
    assert_eq!(rows[2].requests, 0);
    assert_eq!(rows[2].cost, 0.0);

    // The same provider named twice in `known` does not produce two rows.
    let deduped = provider_usage(&[], &[ProviderName::Groq, ProviderName::Groq]);
    assert_eq!(deduped.len(), 1);
}
