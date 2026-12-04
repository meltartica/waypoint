//! Liveness without a database, and the shape of the four service rows.
//!
//! `/health` itself is not driven here: it pings, probes and writes, so a test of it would need
//! all three. What it reports is assembled by `services`, which is pure and tested below.

use super::*;

mod liveness;

/// All four rows, each with a history array.
///
/// "api + database only" is not a smaller answer, it is a broken page: the dashboard maps over
/// every row and an absent history takes the route down. `console` and `chat` were missing for
/// exactly one release before this test existed.
#[test]
fn the_four_service_rows_all_carry_a_history() {
    let pages = PageStatus::unknown();
    let history = History::empty(2);
    let rows = services("ok", &pages, &history);
    for key in ["api", "database", "console", "chat"] {
        let row = rows.get(key).unwrap_or_else(|| panic!("{key} must be reported"));
        let expected = if key == "console" || key == "chat" { "unknown" } else { "ok" };
        assert_eq!(row["status"], expected, "{key}");
        assert_eq!(row["history"].as_array().map(Vec::len), Some(2), "{key}");
    }
}

/// The page statuses are the probed ones, not a copy of the API's: the whole point of two
/// columns is that chat can be down while the console answers.
#[test]
fn the_page_rows_report_their_own_status() {
    let pages = PageStatus { console: PageStatus::OK.to_owned(), chat: PageStatus::DOWN.to_owned() };
    let rows = services("ok", &pages, &History::empty(1));
    assert_eq!(rows["console"]["status"], "ok");
    assert_eq!(rows["chat"]["status"], "down");
    assert_eq!(rows["database"]["status"], "ok");
}
