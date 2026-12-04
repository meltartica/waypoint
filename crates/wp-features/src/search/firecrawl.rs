//! The Firecrawl backend: the optional upgrade, selected by the presence of a key.
//!
//! One `POST /v2/search` with the key in an `Authorization: Bearer` header and
//! `{ query, limit }` as the body. The answer shape moved between versions, so the
//! parser accepts both spellings the TS accepted — `data.web` and a bare `data` — for
//! the same reason it did there: a version bump upstream must not silently turn every
//! search into zero results.
//!
//! Snippets are capped at 400 characters. Firecrawl can return a page's whole
//! `markdown` for a result, and one result of that size would spend the turn's context
//! on a single source the model may not even cite.

use crate::search::format::{clean, title_or_url};
use crate::search::{FetchReply, FetchRequest, SearchConfig, SearchHttp, SearchResult};

/// The endpoint. Pinned to `v2`, which is what the ported call used.
pub const ENDPOINT: &str = "https://api.firecrawl.dev/v2/search";

/// How much of one snippet is kept.
pub const MAX_SNIPPET_CHARS: usize = 400;

/// Run one Firecrawl query.
pub async fn search<H: SearchHttp>(
    http: &H,
    config: &SearchConfig,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchResult>, String> {
    let key = config
        .firecrawl_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| "Firecrawl is not configured on this instance.".to_owned())?;
    let request = FetchRequest {
        url: ENDPOINT.to_owned(),
        headers: vec![
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Authorization".to_owned(), format!("Bearer {key}")),
        ],
        body: Some(request_body(query, limit)),
    };
    let reply = http.fetch(&request).await?;
    parse(&reply, limit)
}

/// The request body, so the test can assert the shape without a transport.
pub fn request_body(query: &str, limit: usize) -> String {
    serde_json::json!({ "query": query, "limit": limit }).to_string()
}

/// Turn one answer into results.
pub fn parse(reply: &FetchReply, limit: usize) -> Result<Vec<SearchResult>, String> {
    if !reply.is_ok() {
        return Err(format!("Firecrawl returned HTTP {}.", reply.status));
    }
    let body: serde_json::Value = serde_json::from_str(&reply.body)
        .map_err(|_| "Firecrawl returned malformed JSON.".to_owned())?;
    // `data.web` is the current shape; a bare `data` array is the older one.
    let rows = body
        .get("data")
        .and_then(|data| data.get("web").or(Some(data)))
        .and_then(serde_json::Value::as_array);
    Ok(rows
        .into_iter()
        .flatten()
        .filter(|row| row.get("url").and_then(serde_json::Value::as_str).is_some())
        .take(limit)
        .map(|row| {
            let url = row
                .get("url")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let snippet = ["description", "snippet", "markdown"]
                .iter()
                .find_map(|key| row.get(*key).and_then(serde_json::Value::as_str))
                .unwrap_or_default();
            SearchResult {
                title: title_or_url(
                    row.get("title")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default(),
                    url,
                ),
                url: url.to_owned(),
                snippet: truncate(&clean(snippet)),
                published_at: None,
            }
        })
        .collect())
}

/// Cut a snippet at [`MAX_SNIPPET_CHARS`], on a character boundary.
fn truncate(text: &str) -> String {
    if text.chars().count() <= MAX_SNIPPET_CHARS {
        return text.to_owned();
    }
    text.chars().take(MAX_SNIPPET_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(body: &str) -> FetchReply {
        FetchReply {
            status: 200,
            content_type: "application/json".to_owned(),
            body: body.to_owned(),
        }
    }

    /// Both response shapes parse, so an upstream version bump does not silently empty
    /// every search.
    #[test]
    fn both_response_shapes_produce_results() {
        let current = r#"{"data":{"web":[{"title":"A","url":"https://a.test","description":"one"}]}}"#;
        let results = parse(&reply(current), 5).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].snippet, "one");

        let older = r##"{"data":[{"title":"B","url":"https://b.test","markdown":"# two"}]}"##;
        let results = parse(&reply(older), 5).unwrap();
        assert_eq!(results[0].title, "B");
        assert_eq!(results[0].snippet, "# two");
    }

    /// A `markdown` snippet is capped, and the query body carries the limit.
    #[test]
    fn a_long_snippet_is_capped_and_the_body_carries_the_limit() {
        let body = format!(
            r#"{{"data":{{"web":[{{"title":"A","url":"https://a.test","markdown":"{}"}}]}}}}"#,
            "m".repeat(MAX_SNIPPET_CHARS + 50)
        );
        let results = parse(&reply(&body), 5).unwrap();
        assert_eq!(results[0].snippet.chars().count(), MAX_SNIPPET_CHARS);

        let sent: serde_json::Value = serde_json::from_str(&request_body("rust", 3)).unwrap();
        assert_eq!(sent["query"], serde_json::json!("rust"));
        assert_eq!(sent["limit"], serde_json::json!(3));
    }

    /// An error status names Firecrawl and its number, and a missing key is a refusal
    /// rather than an anonymous 401.
    #[tokio::test]
    async fn an_error_status_and_a_missing_key_are_named() {
        struct Rejected;
        impl SearchHttp for Rejected {
            async fn fetch(&self, _request: &FetchRequest) -> Result<FetchReply, String> {
                Ok(FetchReply {
                    status: 402,
                    content_type: "application/json".to_owned(),
                    body: "{}".to_owned(),
                })
            }
        }
        let config = SearchConfig {
            firecrawl_key: Some("k".into()),
            ..SearchConfig::default()
        };
        let error = search(&Rejected, &config, "q", 1).await.unwrap_err();
        assert_eq!(error, "Firecrawl returned HTTP 402.");

        let keyless = SearchConfig::default();
        let error = search(&Rejected, &keyless, "q", 1).await.unwrap_err();
        assert!(error.contains("not configured"));
    }
}
