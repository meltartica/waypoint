//! The legal-document format: a tiny plain-text markup, and the validators.
//!
//! Ported from `services/legal-text.ts`, the pure half — no database, no request — because
//! that is what the tests exercise, and because a parser that needs a Prisma client cannot be
//! tested by a repo whose tests run with no database at all.
//!
//! ## The format
//!
//! ```text
//! ## What this service is
//!
//! Waypoint is a self-hosted gateway that forwards your requests to
//! third-party model providers.
//!
//! It does not train models.
//! ```
//!
//! A line starting with `##` (or `#`/`###`) opens a section, **a blank line ends a
//! paragraph**, and consecutive lines are **joined** into one paragraph.
//!
//! The joining is deliberate: a policy pasted from a document arrives hard-wrapped at 80
//! columns, and honouring those breaks puts a line break in the middle of a sentence on a
//! phone. A JSON tree of headings and paragraphs would be either un-editable by hand or
//! un-validatable, and rendered HTML could inject markup into the dashboard.
//!
//! ## What is stored
//!
//! The **raw body**, never the parsed sections: parsing happens on read, so a later fix to
//! [`parse_sections`] reaches text written before it, and the settings page can hand back
//! exactly what was typed instead of a re-serialisation that might not round-trip.
//!
//! ## Every rejection names the fix
//!
//! An operator who pastes a policy without a heading needs to be told to add one, not that
//! "body" is invalid. [`validate_document`] therefore returns messages written as
//! instructions.

use std::collections::BTreeMap;

use crate::legal::sections::heading_of;
pub use crate::legal::sections::parse_sections;
use crate::legal::LIMITS;

/// One section of a rendered document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegalSection {
    /// The heading text, without its `#` markers.
    pub heading: String,
    /// The section's paragraphs, each a joined block of lines.
    pub paragraphs: Vec<String>,
}

/// One document, validated and ready to store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidDocument {
    /// The operator's title, trimmed.
    pub title: String,
    /// The operator's own text, `\n`-normalised and trimmed.
    pub body: String,
    /// Derived from `body`, so a caller does not parse twice.
    pub sections: Vec<LegalSection>,
    /// An `https://` URL or a site-relative path, or empty.
    pub link: String,
    /// Same rule as `link`.
    pub logo: String,
}

/// A document as the settings page submits it: every field may be absent or the wrong type.
#[derive(Debug, Clone, Copy, Default)]
pub struct DocumentInput<'a> {
    /// The title.
    pub title: Option<&'a str>,
    /// The body.
    pub body: Option<&'a str>,
    /// The link.
    pub link: Option<&'a str>,
    /// The logo URL.
    pub logo: Option<&'a str>,
}

/// A document key an operator may use.
///
/// Lowercase letters, digits and hyphens: the key appears inside a footer marker and in the
/// admin URL, and a key with a space or a brace in it would make the marker syntax ambiguous.
pub fn validate_document_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty() {
        return Err("Give the document a key; it becomes the marker used in the footer.".to_owned());
    }
    if id.chars().count() > LIMITS.id {
        return Err(format!("Keep the key under {} characters.", LIMITS.id));
    }
    let mut chars = id.chars();
    let first_ok = chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    if !first_ok || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err(
            "Use lowercase letters, digits and hyphens, starting with a letter or a digit."
                .to_owned(),
        );
    }
    Ok(id)
}

/// A URL an operator may put in a document.
///
/// Only `http(s)` and a site-relative path are accepted. The value ends up in an `href` and
/// an `img src` on an **unauthenticated** page, so `javascript:` and `data:` are exactly the
/// schemes that must not pass, and an allow-list is the only way to be sure a future scheme
/// does not.
pub fn validate_url(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.chars().count() > LIMITS.url {
        return Err(format!("Keep the URL under {} characters.", LIMITS.url));
    }
    if value.chars().any(char::is_whitespace) {
        return Err("A URL cannot contain spaces.".to_owned());
    }
    let lower = value.to_ascii_lowercase();
    let https = lower.starts_with("http://") || lower.starts_with("https://");
    if https && value.len() > lower.find("//").unwrap_or(0) + 2 {
        return Ok(value.to_owned());
    }
    // `//host` is protocol-relative: it leaves this site, so it is not a local path.
    if value.starts_with('/') && !value.starts_with("//") {
        return Ok(value.to_owned());
    }
    Err("Use an https:// URL (or a path starting with /). Other schemes are not allowed here."
        .to_owned())
}

/// Validate one document, returning the parsed form so the caller stores what it validated.
///
/// The body is **optional**. A document that is only a link (a page the operator already
/// publishes elsewhere) and a document that is only a logo are both legitimate, so the rule
/// is that a document must have something to show: text, a link, or a logo.
pub fn validate_document(input: DocumentInput<'_>) -> Result<ValidDocument, BTreeMap<String, String>> {
    let mut errors = BTreeMap::new();
    let title = input.title.unwrap_or_default().trim().to_owned();
    let body = input
        .body
        .unwrap_or_default()
        .replace("\r\n", "\n")
        .trim()
        .to_owned();
    let link = validate_url(input.link.unwrap_or_default());
    let logo = validate_url(input.logo.unwrap_or_default());

    if title.is_empty() {
        errors.insert(
            "title".to_owned(),
            "Give the document a title; it is the link text and the dialog heading.".to_owned(),
        );
    } else if title.chars().count() > LIMITS.title {
        errors.insert(
            "title".to_owned(),
            format!("Keep the title under {} characters.", LIMITS.title),
        );
    }
    if let Err(error) = &link {
        errors.insert("link".to_owned(), error.clone());
    }
    if let Err(error) = &logo {
        errors.insert("logo".to_owned(), error.clone());
    }
    if let Some(message) = body_complaint(&body, &link, &logo) {
        errors.insert("body".to_owned(), message);
    }

    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(ValidDocument {
        sections: parse_sections(&body),
        title,
        body,
        link: link.unwrap_or_default(),
        logo: logo.unwrap_or_default(),
    })
}

/// The body's complaint, if it has one.
///
/// Four rules in precedence order, because only the first one that applies is worth saying
/// out loud. An empty body is fine when a link or a logo stands in for it (a document that
/// only points at a page published elsewhere). An over-long body is over-long whatever it
/// contains. A body with no heading is never then reported as "no paragraph under a heading",
/// which would send the operator to fix a heading they have not written yet.
fn body_complaint(
    body: &str,
    link: &Result<String, String>,
    logo: &Result<String, String>,
) -> Option<String> {
    if body.is_empty() {
        let has_link = link.as_ref().is_ok_and(|value| !value.is_empty());
        let has_logo = logo.as_ref().is_ok_and(|value| !value.is_empty());
        return (!has_link && !has_logo).then(|| {
            "Add the text, a link, or a logo. A document with none of the three has nothing \
             to show."
                .to_owned()
        });
    }
    if body.chars().count() > LIMITS.body {
        return Some(format!(
            "Keep the text under {} characters; it is sent with the login page.",
            LIMITS.body
        ));
    }
    let first = body.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
    if heading_of(first.trim()).is_none() {
        return Some(
            "Start with a section heading, for example \"## What this service is\".".to_owned(),
        );
    }
    let sections = parse_sections(body);
    if sections.is_empty() {
        return Some("Add at least one paragraph under a heading.".to_owned());
    }
    sections
        .iter()
        .find(|section| section.paragraphs.is_empty())
        .map(|empty| {
            format!(
                "The section \"{}\" has no text under it. Remove it or write the paragraph.",
                empty.heading
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validation_names_the_fix_rather_than_the_rule() {
        let errors = validate_document(DocumentInput::default()).unwrap_err();
        assert!(errors["title"].contains("Give the document a title"));
        assert!(errors["body"].contains("Add the text, a link, or a logo"));

        let errors = validate_document(DocumentInput {
            title: Some("Terms"),
            body: Some("no heading here"),
            ..DocumentInput::default()
        })
        .unwrap_err();
        assert!(errors["body"].contains("Start with a section heading"));

        let errors = validate_document(DocumentInput {
            title: Some("Terms"),
            body: Some("## Empty\n\n## Full\n\ntext"),
            ..DocumentInput::default()
        })
        .unwrap_err();
        assert!(errors["body"].contains("The section \"Empty\" has no text"));

        // Text, a link or a logo is enough.
        let link_only = validate_document(DocumentInput {
            title: Some("Terms"),
            link: Some("https://example.test/terms"),
            ..DocumentInput::default()
        })
        .expect("a link-only document is legitimate");
        assert_eq!(link_only.link, "https://example.test/terms");
        assert!(link_only.sections.is_empty());
    }

    /// Only `http(s)` and site-relative paths pass: the value lands in an `href` on a public
    /// page, so a scheme allow-list is the only safe rule.
    #[test]
    fn only_http_and_site_relative_urls_pass() {
        assert_eq!(validate_url("https://a.test/x").unwrap(), "https://a.test/x");
        assert_eq!(validate_url("http://a.test").unwrap(), "http://a.test");
        assert_eq!(validate_url("/legal/terms").unwrap(), "/legal/terms");
        assert_eq!(validate_url("  ").unwrap(), "");
        for bad in ["javascript:alert(1)", "data:text/html,x", "ftp://a.test", "//evil.test", "a b"] {
            assert!(validate_url(bad).is_err(), "{bad} must not pass");
        }
    }

    /// A key becomes a footer marker, so its alphabet is bounded, and it is lowercased.
    #[test]
    fn a_document_key_is_lowercase_digits_and_hyphens() {
        assert_eq!(validate_document_id(" Terms ").unwrap(), "terms");
        assert_eq!(validate_document_id("data-processing-2").unwrap(), "data-processing-2");
        assert!(validate_document_id("").is_err());
        assert!(validate_document_id("has space").is_err());
        assert!(validate_document_id("UPPER").is_ok(), "uppercase is normalised, not refused");
        assert!(validate_document_id("-leading").is_err());
        assert!(validate_document_id("{brace}").is_err());
        assert!(validate_document_id(&"a".repeat(LIMITS.id + 1)).is_err());
    }
}
