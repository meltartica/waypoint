//! The SearXNG backend: keyless, self-hosted, and the default.
//!
//! One `GET /search?q=…&format=json&safesearch=0`. Two failure modes get their own
//! sentence, because both were measured and neither is obvious from the error you
//! would otherwise see:
//!
//! - **A non-JSON body means the JSON API is disabled**, which is SearXNG's default.
//!   `docker/searxng/settings.yml` exists solely to change that. Reporting the raw
//!   failure would surface as a JSON parse error, which points at the wrong thing
//!   entirely.
//! - **A non-2xx is the engine's own status**, passed through with its number so a
//!   502 from a reverse proxy is distinguishable from a 429 from the engine.
//!
//! ## Percent encoding, by hand
//!
//! The query goes into a URL, and the only characters that must survive are the
//! unreserved set plus the space-as-`%20` rule. A query form encoder (`+`) is wrong
//! here: SearXNG's JSON API reads the raw query string, and a `+` reaches the engine
//! as a literal plus in half the deployments.

use crate::search::format::{clean, title_or_url};
use crate::search::{FetchReply, FetchRequest, SearchConfig, SearchHttp, SearchResult, USER_AGENT};

/// Run one SearXNG query.
pub async fn search<H: SearchHttp>(
    http: &H,
    config: &SearchConfig,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchResult>, String> {
    let base = config
        .searxng_url
        .as_deref()
        .unwrap_or_default()
        .trim_end_matches('/');
    let url = format!("{base}/search?q={}&format=json&safesearch=0", percent_encode(query));
    let request = FetchRequest {
        url,
        headers: vec![
            ("Accept".to_owned(), "application/json".to_owned()),
            ("User-Agent".to_owned(), USER_AGENT.to_owned()),
        ],
        body: None,
    };
    let reply = http.fetch(&request).await?;
    parse(&reply, limit)
}

/// Turn one answer into results, or into the sentence that explains it.
pub fn parse(reply: &FetchReply, limit: usize) -> Result<Vec<SearchResult>, String> {
    if !reply.is_ok() {
        return Err(format!("Search backend returned HTTP {}.", reply.status));
    }
    if !reply.is_json() {
        return Err("Search backend returned HTML, not JSON. \
                    The SearXNG instance has the JSON format disabled."
            .to_owned());
    }
    let body: serde_json::Value = serde_json::from_str(&reply.body)
        .map_err(|_| "the search backend returned malformed JSON.".to_owned())?;
    let rows = body.get("results").and_then(serde_json::Value::as_array);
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
            SearchResult {
                title: title_or_url(
                    row.get("title").and_then(serde_json::Value::as_str).unwrap_or_default(),
                    url,
                ),
                url: url.to_owned(),
                snippet: clean(
                    row.get("content")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default(),
                ),
                published_at: row
                    .get("publishedDate")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
            }
        })
        .collect())
}

/// Percent-encode everything outside the unreserved set.
pub fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(*byte));
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16, content_type: &str, body: &str) -> FetchReply {
        FetchReply {
            status,
            content_type: content_type.to_owned(),
            body: body.to_owned(),
        }
    }

    /// **The invariant.** The two failure modes carry distinct sentences: an HTML body
    /// means the JSON API is off, not that the gateway cannot parse.
    #[test]
    fn an_html_body_names_the_disabled_json_api() {
        let error = parse(&reply(200, "text/html", "<html></html>"), 5).unwrap_err();
        assert!(error.contains("JSON format disabled"), "{error}");
        let error = parse(&reply(503, "application/json", "{}"), 5).unwrap_err();
        assert_eq!(error, "Search backend returned HTTP 503.");
    }

    /// Results with no URL are dropped (they cannot be cited) and the limit is honoured.
    #[test]
    fn results_without_a_url_are_dropped_and_the_limit_applies() {
        let body = r#"{"results":[
            {"title":"A","url":"https://a.test","content":"one","publishedDate":"2026-01-02"},
            {"title":"no url"},
            {"title":"","url":"https://b.test","content":"two"},
            {"title":"C","url":"https://c.test","content":"three"}
        ]}"#;
        let results = parse(&reply(200, "application/json; charset=utf-8", body), 2).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title, "A");
        assert_eq!(results[0].published_at.as_deref(), Some("2026-01-02"));
        // An empty title falls back to the URL.
        assert_eq!(results[1].title, "https://b.test");
    }

    /// A query is encoded without turning spaces into `+`, which this API reads
    /// literally.
    #[test]
    fn the_query_is_percent_encoded_without_plus_signs() {
        assert_eq!(percent_encode("rust 2024 & co"), "rust%202024%20%26%20co");
        assert_eq!(percent_encode("a-b_c.d~e"), "a-b_c.d~e");
        assert_eq!(percent_encode("café"), "caf%C3%A9");
    }
}
