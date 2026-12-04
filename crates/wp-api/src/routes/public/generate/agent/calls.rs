//! The tool calls of one round, assembled from their fragments.
//!
//! Split out of [`super`] for the 300-line budget, and it is the right seam anyway: this
//! is the only place that knows a provider streams an argument object in pieces, and it
//! is pure — no state, no clock, no network — so it is testable on its own.
//!
//! ## Why concatenation and not parsing
//!
//! Arguments arrive as partial JSON keyed by `index`. A fragment is routinely not valid
//! JSON on its own (`{"pa`, `th": "x"}`), and a parser asked to read one yields either an
//! error or, worse, an empty object that looks like a no-argument call. The fragments are
//! appended in arrival order and parsed exactly once, by whoever calls
//! [`CallAccumulator::finish`].
//!
//! ## Why the first non-empty id and name win
//!
//! Providers differ: some repeat `id` and `name` on every fragment of a call, some send
//! them only on the first. Keeping the first non-empty value is correct for both, and
//! keeping the last is correct for neither — the later ones are empty.

use wp_types::ToolCall;

/// The tool calls of one round, assembled from their fragments.
#[derive(Default)]
pub(super) struct CallAccumulator {
    parts: Vec<Part>,
}

struct Part {
    index: u32,
    id: String,
    name: String,
    arguments: String,
}

impl CallAccumulator {
    /// Fold one fragment in, creating its slot on the first one.
    pub(super) fn push(
        &mut self,
        index: u32,
        id: Option<&str>,
        name: Option<&str>,
        arguments: Option<&str>,
    ) {
        let at = match self.parts.iter().position(|part| part.index == index) {
            Some(at) => at,
            None => {
                self.parts.push(Part {
                    index,
                    id: String::new(),
                    name: String::new(),
                    arguments: String::new(),
                });
                self.parts.len() - 1
            }
        };
        let part = &mut self.parts[at];
        if let Some(id) = id {
            if part.id.is_empty() {
                id.clone_into(&mut part.id);
            }
        }
        if let Some(name) = name {
            if part.name.is_empty() {
                name.clone_into(&mut part.name);
            }
        }
        if let Some(arguments) = arguments {
            part.arguments.push_str(arguments);
        }
    }

    /// The round's calls, in the order the model named them.
    pub(super) fn finish(&self) -> Vec<ToolCall> {
        self.parts
            .iter()
            .map(|part| ToolCall {
                id: part.id.clone(),
                name: part.name.clone(),
                // Several providers omit `arguments` entirely for a no-argument tool, and
                // an absent field is not the empty JSON object every server expects.
                arguments: if part.arguments.is_empty() {
                    "{}".to_owned()
                } else {
                    part.arguments.clone()
                },
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragments_of_one_call_are_concatenated_in_arrival_order() {
        let mut calls = CallAccumulator::default();
        calls.push(0, Some("call-1"), Some("read_file"), Some("{\"pa"));
        calls.push(0, None, None, Some("th\": \"README"));
        calls.push(0, None, None, Some(".md\"}"));
        let finished = calls.finish();
        assert_eq!(finished.len(), 1);
        assert_eq!(finished[0].arguments, "{\"path\": \"README.md\"}");
        assert_eq!(finished[0].name, "read_file");
    }

    #[test]
    fn interleaved_calls_keep_their_own_slots_and_order() {
        let mut calls = CallAccumulator::default();
        calls.push(0, Some("a"), Some("first"), Some("{\"x\":1}"));
        calls.push(1, Some("b"), Some("second"), Some("{\"y\":2}"));
        calls.push(0, None, None, Some(" "));
        let finished = calls.finish();
        assert_eq!(finished.len(), 2);
        assert_eq!(finished[0].id, "a");
        assert_eq!(finished[1].id, "b");
        assert_eq!(finished[0].arguments, "{\"x\":1} ");
        assert_eq!(finished[1].arguments, "{\"y\":2}");
    }

    #[test]
    fn a_call_with_no_arguments_yields_an_empty_object() {
        let mut calls = CallAccumulator::default();
        calls.push(0, Some("a"), Some("ping"), None);
        assert_eq!(calls.finish()[0].arguments, "{}");
    }

    #[test]
    fn the_first_name_winning_means_a_repeated_one_does_not_overwrite_it() {
        let mut calls = CallAccumulator::default();
        calls.push(0, Some("a"), Some("first"), None);
        calls.push(0, Some("a"), Some(""), None);
        calls.push(0, None, Some("other"), None);
        assert_eq!(calls.finish()[0].name, "first");
    }
}
