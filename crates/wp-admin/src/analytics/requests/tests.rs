//! Tests for the request-log page shape.

use super::*;
use chrono::NaiveDate;

fn at() -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
}

fn item(status: &str, stored: Option<u16>, output_tokens: u32, latency_ms: u32) -> RequestItem {
    RequestItem {
        id: "r1".to_owned(),
        provider: ProviderName::Openai.as_str().to_owned(),
        model: "gpt-4o".to_owned(),
        input_tokens: 100,
        output_tokens,
        cache_read_tokens: 20,
        cache_write_tokens: 0,
        cost: 0.01,
        unpriced: false,
        latency_ms,
        ttft_ms: Some(1_800),
        status: status.to_owned(),
        status_code: stored,
        gateway_key_prefix: Some("sk_abc123".to_owned()),
        client_ip: Some("10.0.0.2".to_owned()),
        user_agent: Some("python-httpx/0.27".to_owned()),
        timestamp: at(),
    }
}

/// **The invariant.** Throughput is measured over the whole request, not over the
/// window after the first token: dividing a burst of 100 tokens by the 200ms that
/// followed an 1800ms reasoning phase reports 500 tok/s for a 50 tok/s request.
#[test]
fn throughput_is_measured_over_the_whole_request() {
    assert_eq!(tokens_per_second(100, 2_000), Some(50.0));
    assert_eq!(tokens_per_second(100, 2_000), Some(50.0), "not 100 / 0.2s");
    assert_eq!(tokens_per_second(0, 2_000), None);
    assert_eq!(tokens_per_second(100, 0), None, "no duration is not an infinite rate");

    let names = NameIndex::default();
    let meta = PageMeta {
        total: 1,
        page: 1,
        page_size: 50,
        ..PageMeta::default()
    };
    let page = shape_page(&[item("success", Some(200), 100, 2_000)], &names, meta);
    assert_eq!(page.items[0].tokens_per_second, Some(50.0));
    assert_eq!(page.items[0].ttft_ms, Some(1_800), "the wait is reported separately");
}

/// A stored status code wins; a row predating the column derives one, so the log never
/// shows a blank or silently claims success.
#[test]
fn a_row_without_a_status_code_derives_one() {
    assert_eq!(status_code_of("success", None), 200);
    assert_eq!(status_code_of("rate_limited", None), 429);
    assert_eq!(status_code_of("failed", None), 500);
    assert_eq!(status_code_of("failed", Some(502)), 502, "the stored code is the truth");

    let names = NameIndex::default();
    let meta = PageMeta {
        total: 2,
        page: 1,
        page_size: 50,
        ..PageMeta::default()
    };
    let page = shape_page(
        &[item("failed", None, 0, 400), item("success", None, 10, 1_000)],
        &names,
        meta,
    );
    assert_eq!(page.items[0].status_code, 500);
    assert_eq!(page.items[1].status_code, 200);
    assert_eq!(page.total, 2);
    assert_eq!(page.len(), 2);
    assert!(!page.is_empty());
}

/// Paging metadata survives shaping unchanged: capped totals, legacy page keys and both
/// cursor tokens are wire fields the browser reads.
#[test]
fn paging_metadata_is_carried_through() {
    let names = NameIndex::default();
    let meta = PageMeta {
        total: TOTAL_CAP,
        total_capped: true,
        page: 1,
        page_size: 25,
        next_cursor: Some("v1.o.1.req-1".to_owned()),
        prev_cursor: Some("v1.n.2.req-2".to_owned()),
    };
    let page = shape_page(&[item("success", Some(200), 10, 1_000)], &names, meta.clone());
    assert_eq!(page.total, TOTAL_CAP);
    assert!(page.total_capped, "10000+ is a lower bound, not an exact count");
    assert_eq!(page.next_cursor, meta.next_cursor);
    assert_eq!(page.prev_cursor, meta.prev_cursor);
    assert_eq!(page.page_size, 25);
}

/// The display name comes from the price snapshot, keyed on the billing id, and a
/// provider with no billing id gets no invented name.
#[test]
fn a_display_name_is_attached_only_when_the_snapshot_knows_it() {
    let prices = vec![PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0)];
    let names = NameIndex::from_prices(&prices);
    assert_eq!(names.len(), 1);
    assert_eq!(names.lookup(ProviderName::Openai, "gpt-4o"), Some("GPT-4o"));
    assert_eq!(names.lookup(ProviderName::Codex, "gpt-4o"), Some("GPT-4o"), "codex bills as openai");
    assert_eq!(names.lookup(ProviderName::Openai, "gpt-4o-mini"), None);
    assert_eq!(
        names.lookup(ProviderName::DeepseekWeb, "deepseek-chat"),
        None,
        "no billing id, no name"
    );
    assert!(NameIndex::default().is_empty());
}
