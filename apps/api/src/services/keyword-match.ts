/*
 * Whole-word matching, shared by the two things that match a message against
 * text a person wrote: knowledge keywords and quick-answer triggers.
 *
 * The first version tested `includes(" " + term + " ")` on a space-padded,
 * lowercased copy of the message. That is genuinely whole-word, and in practice
 * it is too literal: a keyword of `deploy` did not match a question about
 * "deploys", so the entry the person had written went unused exactly when it was
 * needed, and the model answered from nothing. The same applied to `release`,
 * `ship`, `test`, `meeting` - the plurals and gerunds of ordinary nouns.
 *
 * So a term now matches its own inflections: a word that STARTS with the term and
 * continues with at most a few letters. The floor of four characters is what
 * keeps that from being fuzzy matching - `art` does not match `article`, because
 * a short term is allowed no tail at all. A term containing a space is still
 * matched as an exact phrase, since inflecting a phrase has no meaning.
 *
 * Matching stays case-insensitive, literal and unweighted. A wrong canned answer
 * is worse than no answer, which is why nothing here scores or approximates.
 */

/** Terms shorter than this must match exactly; at or above it, inflections do. */
const MIN_PREFIX = 4;

/** Letters a term may absorb as an inflection (`deploy` -> `deploys`, `deploying`). */
const MAX_TAIL = 4;

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Lowercase and collapse whitespace, without adding anything. Callers used to
 * pad the string with spaces before an exact-substring test; the regex here
 * anchors on boundaries itself, so padding is no longer part of the contract.
 */
export function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * True when `normalized` (see `normalizeForMatch`) contains `term` as a word,
 * allowing a simple inflection when the term is long enough to be unambiguous.
 */
export function matchesTerm(normalized: string, term: string): boolean {
  const word = normalizeForMatch(term);
  if (!word) return false;

  const tail = word.length >= MIN_PREFIX ? `[\\p{L}]{0,${MAX_TAIL}}` : "";
  const pattern = new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${escapeRe(word)}${tail}(?![\\p{L}\\p{N}])`,
    "u",
  );
  return pattern.test(normalized);
}
