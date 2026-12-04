//! Table and JSON rendering for every command.
//!
//! The TypeScript CLI had one hard-coded `console.log` per row, indented with two
//! spaces and padded with `padEnd(20)`, plus `chalk` for colour. Colour is dropped
//! here (a piped build log does not want ANSI escapes, and nothing in this crate
//! can check for a TTY without a dependency), but the shape is kept: a heading, an
//! indented aligned table, a trailing blank line.
//!
//! Alignment is computed rather than hard-coded, because `padEnd(20)` was already
//! wrong for `github_copilot`'s label and a fixed width silently truncates the
//! next provider whose label is longer.
//!
//! `--json` prints one JSON document per command instead of a table. Everything
//! printable goes through [`Output`], so a command cannot accidentally hand a
//! `Secret` to a formatter: nothing here takes a token.

use anyhow::Result;
use serde::Serialize;

/// Where a command's output goes, and in which format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Output {
    json: bool,
}

impl Output {
    /// Build an output sink for the chosen format.
    pub fn new(json: bool) -> Self {
        Output { json }
    }

    /// True when the caller asked for `--json`.
    pub fn is_json(&self) -> bool {
        self.json
    }

    /// Render a value as pretty JSON, for `--json`.
    pub fn json_value(&self, value: &impl Serialize) -> Result<String> {
        Ok(serde_json::to_string_pretty(value)?)
    }

    /// Render rows as an aligned table, for the default human format.
    pub fn table(&self, headers: &[&str], rows: &[Vec<String>]) -> String {
        render_table(headers, rows)
    }
}

/// Render an aligned table with a two-space indent, no trailing blank line.
///
/// A row with more cells than headers is not an error: the extra cells get their
/// own trailing column, because dropping them would silently hide a field the
/// server added.
pub fn render_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0).max(headers.len());
    let mut widths: Vec<usize> = vec![0; columns];
    for (index, header) in headers.iter().enumerate() {
        widths[index] = header.chars().count();
    }
    for row in rows {
        for (index, cell) in row.iter().enumerate() {
            widths[index] = widths[index].max(cell.chars().count());
        }
    }

    let mut out = String::new();
    push_row(&mut out, &headers.iter().map(|h| h.to_string()).collect::<Vec<_>>(), &widths);
    for row in rows {
        push_row(&mut out, row, &widths);
    }
    out
}

/// One line, cells padded to `widths` and separated by two spaces.
///
/// Padding is by `chars().count()`, not bytes: a provider label with a non-ASCII
/// character would otherwise shift every column after it.
fn push_row(out: &mut String, cells: &[String], widths: &[usize]) {
    out.push_str("  ");
    for (index, cell) in cells.iter().enumerate() {
        let last = index + 1 == cells.len();
        out.push_str(cell);
        if !last {
            let padding = widths.get(index).copied().unwrap_or(0) + 2 - cell.chars().count();
            out.push_str(&" ".repeat(padding));
        }
    }
    out.push('\n');
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Columns line up, which is the whole contract of a table: a ragged row is
    /// how a fixed `padEnd` becomes visible as a bug rather than as a style.
    #[test]
    fn columns_align_across_every_row() {
        let table = render_table(
            &["PROVIDER", "CREDENTIAL"],
            &[
                vec!["openai".to_owned(), "api_key".to_owned()],
                vec!["github_copilot".to_owned(), "oauth".to_owned()],
            ],
        );
        let lines: Vec<&str> = table.lines().collect();
        assert_eq!(lines.len(), 3, "header plus two rows\n{table}");
        assert_eq!(lines[0], "  PROVIDER        CREDENTIAL");
        assert_eq!(lines[1], "  openai          api_key");
        assert_eq!(lines[2], "  github_copilot  oauth");
    }

    /// A cell wider than its header must widen the column rather than overflow it:
    /// the TS version's fixed width is exactly the case this covers.
    #[test]
    fn the_widest_cell_sets_the_column_width() {
        let table = render_table(&["A", "B"], &[vec!["a much longer value".to_owned(), "b".to_owned()]]);
        let row = table.lines().nth(1).expect("row");
        assert_eq!(row, "  a much longer value  b");
    }

    /// `--json` must emit a parseable document, not formatted text with braces.
    #[test]
    fn json_mode_emits_one_parseable_document() {
        let out = Output::new(true);
        assert!(out.is_json());
        let rendered = out
            .json_value(&serde_json::json!([{ "provider": "openai", "active": true }]))
            .expect("json");
        let parsed: serde_json::Value = serde_json::from_str(&rendered).expect("parseable");
        assert_eq!(parsed[0]["provider"], "openai");
    }
}
