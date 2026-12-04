//! Web search for the request toggle, with two backends behind one interface.
//!
//! Ported from `services/web-search.ts`. **SearXNG is the default** because it needs
//! no key, costs nothing per query and runs in this stack — and because every keyless
//! alternative was measured and rejected:
//!
//! - public SearXNG instances sit behind bot walls (baresearch.org answers "Making
//!   sure you're not a bot!" to everything);
//! - DuckDuckGo's HTML endpoint allows exactly one query per IP, then returns a 202
//!   challenge page that does not clear after 30 s;
//! - Brave's HTML shows a captcha, Mojeek returns 403, and Marginalia has no usable
//!   JSON.
//!
//! Firecrawl is an optional upgrade selected by the presence of `FIRECRAWL_API_KEY`.
//! It is not required.
//!
//! ## Never throws
//!
//! A backend error, a missing configuration or zero results all become
//! `{ results: [], note }`. A search failure inside a tool call must become a tool
//! **result** the model can read ("search failed, answer without it"), not an
//! exception that kills the turn: the user asked a question, and losing the answer
//! because an engine was slow is the worst outcome available.
//!
//! The note is not decoration. An empty result set and a broken backend look
//! identical to a model given only `[]`, so the sentence is what lets it say "I could
//! not search" instead of inventing an answer.

use serde::{Deserialize, Serialize};
use wp_types::ToolDefinition;

pub mod firecrawl;
pub mod format;
pub mod searxng;

pub use format::{clean, numbered_results, results_to_tool_text};

/// The name the model calls.
pub const WEB_SEARCH_TOOL_NAME: &str = "web_search";

/// The documented default deadline, matching the `webSearch.timeoutMs` setting.
pub const DEFAULT_TIMEOUT_MS: u64 = 12_000;

/// The documented default result count, matching `webSearch.maxResults`.
pub const DEFAULT_MAX_RESULTS: usize = 8;

/// The `User-Agent` SearXNG gets, so an operator can tell gateway traffic apart.
pub const USER_AGENT: &str = "Waypoint/1.0";

/// One search result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResult {
    /// Page title, HTML-stripped.
    pub title: String,
    /// Page URL, as the engine reported it.
    pub url: String,
    /// Snippet, HTML-stripped.
    pub snippet: String,
    /// ISO timestamp when the engine reported one; often absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

/// Which backend served a search.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    /// The keyless, self-hosted default.
    Searxng,
    /// The optional upgrade, for better result quality.
    Firecrawl,
}

impl Backend {
    /// The name the model sees in its tool text.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Searxng => "searxng",
            Self::Firecrawl => "firecrawl",
        }
    }
}

/// One search, as the model and the log see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResponse {
    /// The query as trimmed.
    pub query: String,
    /// Which backend served it, so a result can be judged.
    pub backend: Backend,
    /// The results, possibly empty.
    pub results: Vec<SearchResult>,
    /// Why there are no results, when there are none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// What this instance is configured with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchConfig {
    /// `SEARXNG_URL`, when set.
    pub searxng_url: Option<String>,
    /// `FIRECRAWL_API_KEY`, when set.
    pub firecrawl_key: Option<String>,
    /// The deadline for one fetch.
    pub timeout_ms: u64,
    /// The documented default result count.
    pub max_results: usize,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            searxng_url: None,
            firecrawl_key: None,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_results: DEFAULT_MAX_RESULTS,
        }
    }
}

impl SearchConfig {
    /// The backend this configuration selects: Firecrawl wins when its key is present,
    /// SearXNG next, and `None` when neither is configured.
    pub fn backend(&self) -> Option<Backend> {
        let has_key = self
            .firecrawl_key
            .as_deref()
            .is_some_and(|key| !key.trim().is_empty());
        if has_key {
            return Some(Backend::Firecrawl);
        }
        self.searxng_url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty())
            .then_some(Backend::Searxng)
    }
}

pub mod transport;

pub use transport::{FetchReply, FetchRequest, ReqwestSearchHttp, SearchHttp};

/// Run one search. **Never fails**: every problem is a note beside an empty list.
pub async fn web_search<H: SearchHttp>(
    http: &H,
    config: &SearchConfig,
    raw_query: &str,
    limit: Option<usize>,
) -> SearchResponse {
    let query = raw_query.trim().to_owned();
    let Some(backend) = config.backend() else {
        return SearchResponse {
            query,
            backend: Backend::Searxng,
            results: Vec::new(),
            note: Some("Web search is not configured. Set SEARXNG_URL or FIRECRAWL_API_KEY.".to_owned()),
        };
    };
    if query.is_empty() {
        return SearchResponse {
            query,
            backend,
            results: Vec::new(),
            note: Some("Empty query.".to_owned()),
        };
    }
    let limit = limit.unwrap_or(config.max_results).max(1);

    let outcome = match backend {
        Backend::Firecrawl => firecrawl::search(http, config, &query, limit).await,
        Backend::Searxng => searxng::search(http, config, &query, limit).await,
    };
    match outcome {
        Ok(results) if results.is_empty() => SearchResponse {
            query: query.clone(),
            backend,
            results,
            note: Some(format!("No results for \"{query}\".")),
        },
        Ok(results) => SearchResponse {
            query,
            backend,
            results,
            note: None,
        },
        Err(message) => {
            tracing::warn!(backend = backend.as_str(), %message, "web search failed");
            SearchResponse {
                query,
                backend,
                results: Vec::new(),
                note: Some(format!("Search failed: {message}")),
            }
        }
    }
}

/// The tool definition advertised to the model when search is on.
pub fn web_search_tool() -> ToolDefinition {
    ToolDefinition {
        name: WEB_SEARCH_TOOL_NAME.to_owned(),
        description: Some(
            "Search the public web for current information. Use this for anything that \
             may have changed recently, or that you are not confident about. Returns \
             titled results with URLs and snippets."
                .to_owned(),
        ),
        parameters: Some(serde_json::json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "The search query. Be specific; include names and dates.",
                },
            },
            "required": ["query"],
        })),
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    /// A backend that fails, and one that answers with nothing, for the invariant test.
    struct Failing;

    impl SearchHttp for Failing {
        async fn fetch(&self, _request: &FetchRequest) -> Result<FetchReply, String> {
            Err("upstream refused".to_owned())
        }
    }

    struct Empty;

    impl SearchHttp for Empty {
        async fn fetch(&self, _request: &FetchRequest) -> Result<FetchReply, String> {
            Ok(FetchReply {
                status: 200,
                content_type: "application/json".to_owned(),
                body: r#"{"results":[]}"#.to_owned(),
            })
        }
    }

    fn configured() -> SearchConfig {
        SearchConfig {
            searxng_url: Some("http://searxng:8080".into()),
            ..SearchConfig::default()
        }
    }

    /// **The invariant.** An injected failing backend produces `{results: [], note}` and
    /// no error: the turn survives.
    #[tokio::test]
    async fn a_failing_backend_never_throws() {
        let response = web_search(&Failing, &configured(), "rust 2024", None).await;
        assert!(response.results.is_empty());
        assert_eq!(response.note.as_deref(), Some("Search failed: upstream refused"));
        // And the model still gets readable text.
        let text = results_to_tool_text(&response);
        assert!(text.contains("Search failed: upstream refused"), "{text}");
    }

    /// **The invariant, the other two arms.** Missing configuration and zero results are
    /// both notes, and they are different sentences.
    #[tokio::test]
    async fn missing_config_and_zero_results_are_both_notes() {
        let unconfigured = web_search(&Failing, &SearchConfig::default(), "anything", None).await;
        assert_eq!(
            unconfigured.note.as_deref(),
            Some("Web search is not configured. Set SEARXNG_URL or FIRECRAWL_API_KEY.")
        );

        let none = web_search(&Empty, &configured(), "nothing here", None).await;
        assert!(none.results.is_empty());
        assert_eq!(none.note.as_deref(), Some("No results for \"nothing here\"."));

        let blank = web_search(&Empty, &configured(), "   ", None).await;
        assert_eq!(blank.note.as_deref(), Some("Empty query."));
    }

    /// Firecrawl wins when its key is present; SearXNG is the fallback; a blank value
    /// counts as absent.
    #[test]
    fn firecrawl_wins_when_its_key_is_set() {
        let both = SearchConfig {
            firecrawl_key: Some("fc-key".into()),
            ..configured()
        };
        assert_eq!(both.backend(), Some(Backend::Firecrawl));
        assert_eq!(configured().backend(), Some(Backend::Searxng));
        let blank = SearchConfig {
            firecrawl_key: Some("  ".into()),
            searxng_url: Some("".into()),
            ..SearchConfig::default()
        };
        assert_eq!(blank.backend(), None);
    }

    /// The tool text numbers its results and instructs the model to cite them.
    #[tokio::test]
    async fn the_tool_text_numbers_its_sources_and_asks_for_citations() {
        struct One;
        impl SearchHttp for One {
            async fn fetch(&self, _request: &FetchRequest) -> Result<FetchReply, String> {
                Ok(FetchReply {
                    status: 200,
                    content_type: "application/json".to_owned(),
                    body: r#"{"results":[{"title":"Rust","url":"https://rust.test","content":"fast"}]}"#
                        .to_owned(),
                })
            }
        }
        let response = web_search(&One, &configured(), "rust", None).await;
        let text = results_to_tool_text(&response);
        assert!(text.contains("[1] Rust"), "{text}");
        assert!(text.contains("https://rust.test"));
        assert!(text.contains("Cite the sources you use as [1], [2]"));
    }
}
