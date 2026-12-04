//! The body format: `##` headings, blank-line paragraphs, joined lines.
//!
//! Split from `legal/parse.rs` at the 300-line budget: that file is the **validators**, this one is
//! the **parser** they call. The joining rule is the reason this is its own concern: a policy pasted
//! from a document arrives hard-wrapped at 80 columns, and honouring those breaks puts a line break
//! in the middle of a sentence on a phone. A blank line is the only paragraph separator.

use crate::legal::parse::LegalSection;

/// Turn the stored body into sections.
///
/// One pass: a heading opens a section, a blank line flushes the paragraph buffer, and a body
/// line joins the current paragraph.
pub fn parse_sections(body: &str) -> Vec<LegalSection> {
    let mut sections: Vec<LegalSection> = Vec::new();
    let mut buffer: Vec<String> = Vec::new();
    let mut open = false;
    for raw in body.replace("\r\n", "\n").split('\n') {
        let line = raw.trim();
        if let Some(heading) = heading_of(line) {
            if open {
                push_paragraph(&mut sections, &mut buffer);
            }
            sections.push(LegalSection {
                heading: heading.to_owned(),
                paragraphs: Vec::new(),
            });
            open = true;
            continue;
        }
        if line.is_empty() {
            push_paragraph(&mut sections, &mut buffer);
            continue;
        }
        if open {
            buffer.push(line.to_owned());
        }
    }
    push_paragraph(&mut sections, &mut buffer);
    sections
}

/// Move the buffer into the last section as one paragraph.
///
/// The join is with a single space, which is the whole "hard-wrapped text becomes a sentence"
/// rule; an empty buffer contributes nothing.
fn push_paragraph(sections: &mut [LegalSection], buffer: &mut Vec<String>) {
    let text = buffer.join(" ").trim().to_owned();
    buffer.clear();
    if text.is_empty() {
        return;
    }
    if let Some(section) = sections.last_mut() {
        section.paragraphs.push(text);
    }
}

/// The heading text of a line, when the line is a heading.
pub fn heading_of(line: &str) -> Option<&str> {
    let hashes = line.bytes().take_while(|byte| *byte == b'#').count();
    if !(1..=3).contains(&hashes) {
        return None;
    }
    let rest = line[hashes..].strip_prefix(' ')?.trim();
    (!rest.is_empty()).then_some(rest)
}


#[cfg(test)]
mod tests {
    use super::*;


    /// **The invariant.** A blank line ends a paragraph and consecutive lines are JOINED, so a
    /// hard-wrapped policy does not break mid-sentence.
    #[test]
    fn a_blank_line_ends_a_paragraph_and_consecutive_lines_are_joined() {
        let body = "## What this is\n\nWaypoint is a gateway that\nforwards requests.\n\nIt does not train models.\n\n## Your account\n\nYou own your credentials.";
        let sections = parse_sections(body);
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].heading, "What this is");
        assert_eq!(
            sections[0].paragraphs,
            vec![
                "Waypoint is a gateway that forwards requests.".to_owned(),
                "It does not train models.".to_owned()
            ]
        );
        assert_eq!(sections[1].paragraphs.len(), 1);
    }

    /// A heading is `#`, `##` or `###` with a space; anything else is body text, including a
    /// line of `####` and a `#hashtag`.
    #[test]
    fn only_one_to_three_hashes_with_a_space_open_a_section() {
        assert_eq!(parse_sections("## A\n\ntext"), vec![LegalSection {
            heading: "A".into(),
            paragraphs: vec!["text".into()]
        }]);
        assert!(parse_sections("#### Deep\n\ntext").is_empty());
        assert!(parse_sections("#hashtag\n").is_empty());
        assert!(parse_sections("## \n").is_empty());
    }

}
