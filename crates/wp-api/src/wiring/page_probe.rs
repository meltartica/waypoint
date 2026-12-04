//! The two page documents of the site, probed for `/health`.
//!
//! ## Why two pages and not one "site" badge
//!
//! The console and the chat are **separate documents with separate bundles**
//! (`apps/web/index.html` -> `/src/console.tsx`, `apps/web/chat.html` -> `/src/chat.tsx`).
//! One can be broken while the other and the API are fine, and a combined badge would hide
//! exactly that. So each is probed and reported on its own.
//!
//! ## Why a title marker and not the status code
//!
//! `/chat` falls back to `index.html` in nginx when `chat.html` is missing from the build, so a
//! broken page answers **200 with the console bundle** and a "did the response succeed" check
//! calls it healthy. The document's own `<title>` is the only thing in the response that differs,
//! and it survives a build because titles are not hashed.
//!
//! ## An unanswered probe is `unknown`, never `down`
//!
//! An unset `WEB_ORIGIN`, a DNS failure inside the container or a rejected connection says
//! nothing about whether the page works. Reporting `down` there would send an operator looking
//! for a broken bundle that is fine, which is worse than admitting the probe did not run.

use std::time::Duration;

/// `WEB_ORIGIN`: where the site is reachable from this container.
pub const ENV_VAR: &str = "WEB_ORIGIN";

/// The nginx service on the compose network, so the probe works out of the box.
pub const DEFAULT_ORIGIN: &str = "http://web:80";

/// Long enough for a local round trip, short enough that a hung site cannot hold the page.
const TIMEOUT: Duration = Duration::from_secs(4);

/// The console document's title. `apps/web/index.html` carries exactly this.
pub const CONSOLE_MARKER: &str = "<title>Waypoint</title>";

/// The chat document's title. `apps/web/chat.html` carries exactly this.
pub const CHAT_MARKER: &str = "<title>Waypoint Chat</title>";

/// One page document: the path it is served at and the marker only it carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Page {
    /// `console` or `chat`, the key the health payload reports under.
    pub key: &'static str,
    /// The path the document answers at.
    pub path: &'static str,
    /// A string only that document contains.
    pub marker: &'static str,
}

/// Both documents, in the order the page lists them.
pub const PAGES: [Page; 2] = [
    Page { key: "console", path: "/console", marker: CONSOLE_MARKER },
    Page { key: "chat", path: "/chat", marker: CHAT_MARKER },
];

/// The three statuses, as the page reads them.
///
/// `unknown` is a first-class answer rather than a missing value: the column exists to say
/// "nobody looked", which is different from "it is broken" and from "it works".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageStatus {
    /// The console document at `/console`.
    pub console: String,
    /// The chat document at `/chat`.
    pub chat: String,
}

impl PageStatus {
    /// `ok`: the document answered with its own marker.
    pub const OK: &'static str = "ok";
    /// `down`: the document answered without its marker, or did not answer successfully.
    pub const DOWN: &'static str = "down";
    /// `unknown`: the probe never ran, or the body could not be read.
    pub const UNKNOWN: &'static str = "unknown";

    /// Both pages unknown, which is what a probe that never ran reports.
    pub fn unknown() -> Self {
        Self {
            console: Self::UNKNOWN.to_owned(),
            chat: Self::UNKNOWN.to_owned(),
        }
    }
}

/// Probe one document. `ok` when the marker is in the body, `down` when it is not.
///
/// The client is built per probe rather than held: this runs at most once per sample interval,
/// and a shared client would carry a connection pool for two requests every five minutes.
pub async fn probe(origin: &str, page: Page) -> String {
    let url = format!("{}{}", origin.trim_end_matches('/'), page.path);
    let Ok(client) = reqwest::Client::builder().timeout(TIMEOUT).build() else {
        return PageStatus::UNKNOWN.to_owned();
    };
    let Ok(response) = client.get(&url).header("accept", "text/html").send().await else {
        // No answer at all: the site was not reachable from here, which the probe cannot tell
        // apart from the site being down - so it reports the one thing it knows.
        return PageStatus::UNKNOWN.to_owned();
    };
    if !response.status().is_success() {
        return PageStatus::DOWN.to_owned();
    }
    match response.text().await {
        Ok(body) if body.contains(page.marker) => PageStatus::OK.to_owned(),
        // A 200 body without the marker is the nginx fallback: the document is missing from the
        // build, which is the failure this column exists to catch.
        Ok(_) => PageStatus::DOWN.to_owned(),
        Err(_) => PageStatus::UNKNOWN.to_owned(),
    }
}

/// Probe both documents. Two independent requests, so they go out together.
pub async fn probe_all(origin: &str) -> PageStatus {
    let (console, chat) = tokio::join!(probe(origin, PAGES[0]), probe(origin, PAGES[1]));
    PageStatus { console, chat }
}

#[cfg(test)]
mod tests;
