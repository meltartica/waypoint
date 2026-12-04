//! CSV for the billing export: quoted only where it must be.
//!
//! Ported from `csvValue` / `csvHeader` / `csvRow` / `exportColumns` in
//! `apps/api/src/services/billing.ts`. The rows these produce are a **claim about
//! money**, so the honesty rules travel with the columns rather than the SQL:
//!
//! 1. `unpriced` is always a column. A model with no catalog price is charged at 0, so a
//!    total that hides the count may be too low while looking exact.
//! 2. Cache tokens are separate columns, never added into the token counts.
//! 3. `failed` is a column: "0 cost, 8 requests" is a fact worth seeing.
//! 4. A window is `[from, to)` — the caller's concern, stated here because two adjacent
//!    months must not both count a request on a boundary.
//!
//! ## Why not quote everything
//!
//! Quoting every field is also valid CSV and it makes every number arrive as **text** in
//! some tools, which is how an accounting import ends up with a cost column nobody can
//! sum. So a value is quoted exactly when it must be: a comma, a quote, a newline, or
//! leading/trailing whitespace. RFC 4180, which is what spreadsheets expect.

use serde_json::{Map, Value};

/// What an export groups by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportKind {
    /// Every request as a row.
    Requests,
    /// Per model.
    Models,
    /// Per provider.
    Providers,
    /// Per user, for a caller allowed to see everyone's.
    Users,
    /// Per calendar day.
    Days,
}

impl ExportKind {
    /// The query-string spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Requests => "requests",
            Self::Models => "models",
            Self::Providers => "providers",
            Self::Users => "users",
            Self::Days => "days",
        }
    }

    /// Parse a query-string value.
    pub fn parse(value: &str) -> Option<Self> {
        [Self::Requests, Self::Models, Self::Providers, Self::Users, Self::Days]
            .into_iter()
            .find(|kind| kind.as_str() == value)
    }
}

/// The per-request columns, in the order a spreadsheet reads them.
pub const REQUEST_COLUMNS: [&str; 21] = [
    "id",
    "timestamp",
    "user_id",
    "gateway_key_prefix",
    "provider",
    "model",
    "status",
    "status_code",
    "outcome",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "cost",
    "unpriced",
    "latency_ms",
    "ttft_ms",
    "upstream_attempts",
    "client_ip",
    "user_agent",
    "error",
];

/// The aggregate columns every breakdown shares.
pub const AGGREGATE_COLUMNS: [&str; 9] = [
    "requests",
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "cost",
    "unpriced",
    "failed",
    "avgLatencyMs",
];

/// The columns a CSV of this kind will have, so a header can precede the rows.
pub fn export_columns(kind: ExportKind) -> Vec<&'static str> {
    match kind {
        ExportKind::Requests => REQUEST_COLUMNS.to_vec(),
        ExportKind::Days => {
            let mut columns = vec!["day"];
            columns.extend_from_slice(&AGGREGATE_COLUMNS);
            columns
        }
        ExportKind::Users => {
            let mut columns = vec!["key", "email"];
            columns.extend_from_slice(&AGGREGATE_COLUMNS);
            columns
        }
        ExportKind::Models | ExportKind::Providers => {
            let mut columns = vec!["key"];
            columns.extend_from_slice(&AGGREGATE_COLUMNS);
            columns
        }
    }
}

/// One value, escaped for CSV.
///
/// `null` and a missing column are both the empty field: a spreadsheet reads them the same
/// way, and `null` as text is worse than a blank.
pub fn csv_value(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    let text = match value {
        Value::Null => return String::new(),
        Value::String(text) => text.clone(),
        // An object in a CSV cell is the JSON, which is at least lossless.
        other => other.to_string(),
    };
    let needs_quotes = text.contains([',', '"', '\n', '\r'])
        || text.starts_with(' ')
        || text.ends_with(' ');
    if needs_quotes {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

/// A header line for `columns`.
pub fn csv_header(columns: &[&str]) -> String {
    columns
        .iter()
        .map(|column| csv_value(Some(&Value::String((*column).to_owned()))))
        .collect::<Vec<_>>()
        .join(",")
}

/// One row, in `columns` order. A column the row does not have is an empty field.
pub fn csv_row(columns: &[&str], row: &Map<String, Value>) -> String {
    columns
        .iter()
        .map(|column| csv_value(row.get(*column)))
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(value: Value) -> Map<String, Value> {
        value.as_object().cloned().expect("an object")
    }

    /// The quoting rule: only where CSV requires it. Quoting everything makes a number a
    /// string in some tools, which is how a cost column stops being summable.
    #[test]
    fn a_value_is_quoted_only_when_it_must_be() {
        assert_eq!(csv_value(Some(&json!(12.5))), "12.5");
        assert_eq!(csv_value(Some(&json!(true))), "true");
        assert_eq!(csv_value(Some(&json!("plain"))), "plain");
        assert_eq!(csv_value(Some(&json!("a,b"))), "\"a,b\"");
        assert_eq!(csv_value(Some(&json!("line\nbreak"))), "\"line\nbreak\"");
        assert_eq!(csv_value(Some(&json!(" padded"))), "\" padded\"");
        assert_eq!(csv_value(Some(&json!("padded "))), "\"padded \"");
        assert_eq!(csv_value(Some(&Value::Null)), "");
        assert_eq!(csv_value(None), "");
    }

    /// Internal quotes double, per RFC 4180, or the field silently ends early.
    #[test]
    fn an_internal_quote_is_doubled() {
        assert_eq!(csv_value(Some(&json!("say \"hi\""))), "\"say \"\"hi\"\"\"");
    }

    /// A row follows the column order it was given, and a missing column is blank rather
    /// than shifting the rest of the line left.
    #[test]
    fn a_row_follows_the_column_order() {
        let values = row(json!({
            "id": "r1",
            "cost": 0.25,
            "error": null,
            "user_agent": "a \"quoted\" agent"
        }));
        let line = csv_row(&["id", "cost", "error", "missing", "user_agent"], &values);
        assert_eq!(line, "r1,0.25,,,\"a \"\"quoted\"\" agent\"");
        assert_eq!(csv_header(&["id", "cost"]), "id,cost");
    }

    /// Every breakdown carries `unpriced` and `failed`, and the token columns are separate
    /// from the cache columns: a total that hid either would be a number that looks exact.
    #[test]
    fn every_breakdown_reports_unpriced_and_failed() {
        for kind in [
            ExportKind::Models,
            ExportKind::Providers,
            ExportKind::Users,
            ExportKind::Days,
        ] {
            let columns = export_columns(kind);
            assert!(columns.contains(&"unpriced"), "{kind:?}");
            assert!(columns.contains(&"failed"), "{kind:?}");
            assert!(columns.contains(&"cacheRead"), "{kind:?}");
            assert!(!columns.contains(&"tokens"), "{kind:?} has no folded token column");
        }
        let requests = export_columns(ExportKind::Requests);
        assert_eq!(requests.len(), 21);
        assert!(requests.contains(&"cache_read_tokens"));
        assert!(requests.contains(&"upstream_attempts"));
        assert!(requests.contains(&"outcome"));
        assert_eq!(ExportKind::parse("days"), Some(ExportKind::Days));
        assert_eq!(ExportKind::parse("everything"), None);
        assert_eq!(ExportKind::Users.as_str(), "users");
    }
}
