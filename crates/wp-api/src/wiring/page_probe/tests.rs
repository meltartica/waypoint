//! The probe markers, without a server.
//!
//! The marker is a contract between three files that no compiler connects:
//! `apps/web/index.html`, `apps/web/chat.html` and this module. Rename a title and the probe
//! reports a working page as `down`, which is worse than no column at all. So the strings are
//! pinned here, and `apps/web/tests/page-documents.test.ts` pins the same strings against the
//! documents themselves.

use super::*;

/// The two documents the payload reports, in the order the page lists them.
#[test]
fn there_is_one_page_per_document() {
    assert_eq!(PAGES.len(), 2);
    assert_eq!(PAGES[0].key, "console");
    assert_eq!(PAGES[1].key, "chat");
}

/// The paths are absolute and distinct, so one probe cannot answer for the other.
#[test]
fn each_page_has_its_own_path() {
    for page in PAGES {
        assert!(page.path.starts_with('/'), "{}", page.path);
    }
    assert_ne!(PAGES[0].path, PAGES[1].path);
}

/// The markers must be the titles the documents really carry, and must differ: a shared marker
/// would make the nginx fallback (console served at /chat) look healthy.
#[test]
fn the_markers_are_the_document_titles() {
    assert_eq!(CONSOLE_MARKER, "<title>Waypoint</title>");
    assert_eq!(CHAT_MARKER, "<title>Waypoint Chat</title>");
    assert_ne!(CONSOLE_MARKER, CHAT_MARKER);
    assert!(CHAT_MARKER.contains("Waypoint"), "the chat title extends the console one");
}

/// A probe that never ran reports unknown on both, never down.
#[test]
fn an_unrun_probe_is_unknown_on_both_pages() {
    let status = PageStatus::unknown();
    assert_eq!(status.console, PageStatus::UNKNOWN);
    assert_eq!(status.chat, PageStatus::UNKNOWN);
    assert_ne!(PageStatus::UNKNOWN, PageStatus::DOWN);
}

/// The default origin is the compose service, and the environment variable is read once by
/// `Config` - a second lookup here would let the two disagree after a reload.
#[test]
fn the_default_origin_is_the_web_service() {
    assert_eq!(DEFAULT_ORIGIN, "http://web:80");
    assert_eq!(ENV_VAR, "WEB_ORIGIN");
}
