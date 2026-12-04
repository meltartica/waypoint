//! The HTTP seam: one fetch, and the reqwest implementation of it.
//!
//! Split from `search/mod.rs` at the 300-line budget. That file decides **what to ask** (which
//! backend, which query, what to do with an answer); this one is **how bytes travel**, which is
//! what the tests replace.


/// One outbound fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchRequest {
    /// Absolute URL.
    pub url: String,
    /// Header name/value pairs.
    pub headers: Vec<(String, String)>,
    /// Body, for the POST backends.
    pub body: Option<String>,
}

/// One answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchReply {
    /// Status code.
    pub status: u16,
    /// Content type, lowercased.
    pub content_type: String,
    /// The body, as text.
    pub body: String,
}

impl FetchReply {
    /// True for a 2xx.
    pub const fn is_ok(&self) -> bool {
        self.status >= 200 && self.status < 300
    }

    /// True when the body claims to be JSON.
    pub fn is_json(&self) -> bool {
        self.content_type.contains("json")
    }
}

/// Performs one fetch. Implemented by [`ReqwestSearchHttp`] and by a canned client in
/// the tests — which is how "a backend error never throws" is provable offline.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait SearchHttp {
    /// Perform the fetch, or explain why it could not be performed.
    async fn fetch(&self, request: &FetchRequest) -> Result<FetchReply, String>;
}
/// The real transport.
#[derive(Debug, Clone, Default)]
pub struct ReqwestSearchHttp {
    client: reqwest::Client,
}

impl ReqwestSearchHttp {
    /// Build one over a pre-configured reqwest client. The client carries the deadline, so the
    /// `webSearch.timeoutMs` setting has exactly one reader.
    pub const fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl SearchHttp for ReqwestSearchHttp {
    async fn fetch(&self, request: &FetchRequest) -> Result<FetchReply, String> {
        let mut builder = match request.body {
            Some(_) => self.client.post(&request.url),
            None => self.client.get(&request.url),
        };
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }
        let response = builder.send().await.map_err(|err| {
            if err.is_timeout() {
                "the search backend did not answer in time".to_owned()
            } else {
                "the search backend is unreachable".to_owned()
            }
        })?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let body = response.text().await.unwrap_or_default();
        Ok(FetchReply { status, content_type, body })
    }
}
