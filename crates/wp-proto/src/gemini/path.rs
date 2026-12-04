//! The `:method` suffix split for `/v1beta/models/:rest{.+}`.
//!
//! Two facts from the TS route, both load-bearing:
//!
//! - **The suffix is decided by `includes`, before the model is extracted.** A
//!   segment with neither `:generateContent` nor `:streamGenerateContent` is a 404
//!   `Unsupported method.`, not a request with a strange model id.
//! - **The model is what sits before the *last* colon, then after the *last*
//!   slash.** `models/gemini-2.5-pro:generateContent` and
//!   `gemini-2.5-pro:generateContent` must both resolve to `gemini-2.5-pro`; a
//!   model id that itself contains a colon keeps it, because only the final suffix
//!   is stripped.
//!
//! `segment` is the path segment only. A query string never reaches it.

/// Which Gemini method a request asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// Buffered: one candidate in one JSON body.
    GenerateContent,
    /// Streaming: one whole candidate object per SSE `data:` frame.
    StreamGenerateContent,
}

/// A parsed model segment: the resolved model id and the method.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelPath {
    /// The bare model id, with the `models/` prefix and the method suffix removed.
    pub model: String,
    /// What the caller asked for.
    pub method: Method,
}

/// Decide the method from the raw segment.
///
/// # Errors
///
/// `"Unsupported method."` for a segment carrying neither known suffix; the route
/// answers that as a Gemini-envelope 404.
pub fn split_method(segment: &str) -> Result<Method, &'static str> {
    // Streaming is checked first: `:streamGenerateContent` also contains the
    // buffered spelling in every casing an encoder might produce, and the
    // buffered branch must never win that tie.
    if segment.contains(":streamGenerateContent") {
        Ok(Method::StreamGenerateContent)
    } else if segment.contains(":generateContent") {
        Ok(Method::GenerateContent)
    } else {
        Err("Unsupported method.")
    }
}

/// The bare model id from the raw segment: strip the last `:suffix`, then the last
/// `path/` prefix.
pub fn model_of(segment: &str) -> String {
    let without_method = match segment.rfind(':') {
        Some(cut) => &segment[..cut],
        None => segment,
    };
    match without_method.rfind('/') {
        Some(cut) => without_method[cut + 1..].to_owned(),
        None => without_method.to_owned(),
    }
}

/// Parse a model segment into its model id and method.
///
/// # Errors
///
/// `"Unsupported method."`, exactly as [`split_method`] reports it — the method is
/// validated before the id is trusted, because a 404 must not depend on how odd the
/// model id looks.
pub fn parse_path(segment: &str) -> Result<ModelPath, &'static str> {
    let method = split_method(segment)?;
    Ok(ModelPath {
        model: model_of(segment),
        method,
    })
}
