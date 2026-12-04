//! The token counter.
//!
//! Ported from `packages/adapters/src/token-counter.ts`, with one unavoidable
//! difference: TS used `js-tiktoken`'s real `cl100k_base` encoder. This workspace
//! forbids anything whose build script compiles C, and a full BPE vocabulary is a
//! megabyte of data for a number that is already an *estimate* for every provider
//! except OpenAI. So this is a documented approximation, not a tokenizer.
//!
//! ## The approximation
//!
//! `cl100k_base` averages about four ASCII characters per token, and one token per
//! CJK character. So: each maximal run of ASCII characters costs `ceil(len / 4)`
//! (never less than one per run, because a lone `a` is still a token), and every
//! non-ASCII character costs one. That tracks the real encoder within a few
//! percent on prose and under-counts code, which is the safe direction for a
//! fallback: the number is only ever used when a provider reported no usage, and
//! under-reporting a fallback beats inventing precision.
//!
//! The `+4` per message in [`TokenCounter::count_messages`] is the role and
//! separator overhead OpenAI documents, carried over verbatim.

use wp_types::{content_to_text, Message, MessageRole};

/// Tokens in one string, by the approximation above.
pub fn count(text: &str) -> usize {
    let mut tokens = 0usize;
    let mut run = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            run += 1;
            continue;
        }
        tokens += ascii_run_tokens(run);
        run = 0;
        // One token per CJK character, which is what cl100k does.
        tokens += 1;
    }
    tokens + ascii_run_tokens(run)
}

/// `ceil(run / 4)`, and zero only for an empty run.
fn ascii_run_tokens(run: usize) -> usize {
    run.div_ceil(4)
}

/// The counter the adapters and the buffered-fallback path share.
#[derive(Debug, Clone, Copy, Default)]
pub struct TokenCounter;

impl TokenCounter {
    /// A counter.
    pub const fn new() -> Self {
        Self
    }

    /// Tokens in one string.
    pub fn count_tokens(&self, text: &str) -> usize {
        count(text)
    }

    /// Tokens in a whole conversation, including per-message overhead.
    pub fn count_messages(&self, messages: &[Message]) -> usize {
        messages
            .iter()
            .map(|message| {
                // Role, separators, and the reply priming `cl100k` charges for.
                4 + count(role_name(message.role)) + count(&content_to_text(&message.content))
            })
            .sum()
    }
}

/// The role as the encoder sees it.
const fn role_name(role: MessageRole) -> &'static str {
    match role {
        MessageRole::System => "system",
        MessageRole::User => "user",
        MessageRole::Assistant => "assistant",
        MessageRole::Tool => "tool",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_string_costs_nothing() {
        assert_eq!(count(""), 0);
        assert_eq!(count("   "), 1);
    }

    /// Four ASCII characters per token, rounded up, and a lone character is never
    /// free: a zero-token message would make an empty reply invisible in the
    /// request log.
    #[test]
    fn ascii_runs_round_up_and_never_vanish() {
        assert_eq!(count("a"), 1);
        assert_eq!(count("abcd"), 1);
        assert_eq!(count("abcde"), 2);
        assert_eq!(count("hello world"), 3);
    }

    /// One token per CJK character, and the run on either side of it is not lost.
    #[test]
    fn non_ascii_counts_per_character_and_does_not_eat_the_neighbours() {
        assert_eq!(count("你好"), 2);
        assert_eq!(count("a你好b"), 1 + 2 + 1);
    }

    /// Monotonicity is the property callers rely on: a longer prompt never counts
    /// fewer tokens, so a budget check cannot be gamed by adding text.
    #[test]
    fn counting_is_monotonic() {
        let base = "the quick brown fox jumps over the lazy dog";
        let mut previous = 0;
        for end in 0..=base.len() {
            let here = count(&base[..end]);
            assert!(here >= previous, "{end}");
            previous = here;
        }
    }
}
