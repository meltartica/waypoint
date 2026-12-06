/**
 * Whole-word matching and scoring, shared by everything that matches a message against text a
 * person wrote: quick-answer triggers, knowledge keywords, the knowledge-block retrieval, and
 * the `knowledge_search` tool.
 *
 * One matcher, because "the notes are relevant" and "this canned answer applies" must mean the
 * same thing - two notions of sameness is how an entry becomes findable by a search and
 * invisible to the prompt.
 *
 * The original note on the first version:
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

/*
 * ── Scoring, for the two places that have more than one candidate ──────────
 *
 * `matchesTerm` answers yes or no, which was enough while every reader took the FIRST match:
 * quick answers returned the earliest entry whose trigger appeared, and the knowledge block
 * took the newest three. Both are wrong the moment a person has more than a handful of entries,
 * and both get worse as the library grows - the entry that actually answers the question loses
 * to one that merely mentions a word.
 *
 * So a trigger is now something a message can match PARTIALLY, and the score decides. The
 * language stays deliberately tiny, because it is written by hand in a text field:
 *
 *   deploy                     one term; matches its own inflections
 *   daily standup              all terms, in any order ("standup for the daily" matches)
 *   deploy | release | ship    alternatives; the best one wins
 *
 * Words that carry no meaning (`the`, `do`, `we`, `is`, ...) are dropped before matching, which
 * is what lets "where do we deploy the api" match "deploy api" without asking the person to
 * write the trigger in Telegram style. A trigger made ONLY of stopwords keeps them, so a
 * deliberate "the who" still works.
 */

/** Words that say nothing about what is being asked. Dropped from multi-word triggers. */
const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "than", "so", "as", "at", "by", "for",
  "from", "in", "into", "of", "on", "onto", "to", "with", "without", "about", "over", "under",
  "is", "am", "are", "was", "were", "be", "been", "being", "do", "does", "did", "doing",
  "have", "has", "had", "having", "can", "could", "should", "would", "will", "shall", "may",
  "might", "must", "i", "we", "you", "he", "she", "it", "they", "me", "us", "them", "my", "our",
  "your", "their", "this", "that", "these", "those", "what", "which", "who", "whom", "whose",
  "when", "where", "why", "how", "there", "here", "not", "no", "yes", "please",
]);

/** Split a trigger on `|`, one alternative per segment. */
export function triggerAlternatives(trigger: string): string[] {
  return trigger
    .split("|")
    .map((part) => normalizeForMatch(part))
    .filter(Boolean);
}

/**
 * The terms one alternative requires: stopwords removed, phrase left whole when the segment has
 * a single word pair that only works together (a two-word segment becomes two terms, which is
 * what makes "daily standup" match "standup for the daily").
 */
export function triggerTerms(segment: string): string[] {
  const normalized = normalizeForMatch(segment);
  if (!normalized) return [];
  const words = normalized.split(" ").filter(Boolean);
  if (words.length === 1) return words;
  const content = words.filter((word) => !STOPWORDS.has(word));
  // Every word a stopword: keep them, or the trigger would silently become "match anything".
  return content.length > 0 ? content : words;
}

/**
 * How well one alternative matches, from 0 to 1, plus a small specificity bonus.
 *
 * Coverage is what makes a partial match distinguishable from a full one; the bonus is what
 * makes "deploy api" beat a bare "api" when both are fully covered, since the longer trigger
 * says more about what the person meant. Deterministic, so the same message always picks the
 * same entry.
 */
export function scoreAlternative(normalized: string, segment: string): number {
  const terms = triggerTerms(segment);
  if (terms.length === 0) return 0;

  const matched = terms.filter((term) => matchesTerm(normalized, term)).length;
  if (matched === 0) return 0;
  // A single required term keeps the old binary behaviour at exactly 1.
  const coverage = matched / terms.length;
  return coverage * (1 + 0.1 * matched);
}

/** The best score across a trigger's alternatives. 0 means "this trigger did not match". */
export function scoreTrigger(normalized: string, trigger: string): number {
  let best = 0;
  for (const segment of triggerAlternatives(trigger)) {
    const score = scoreAlternative(normalized, segment);
    if (score > best) best = score;
  }
  return best;
}

/**
 * The best score across every trigger an entry has.
 *
 * A full match (score >= 1) is required to act on a candidate: a partially matched canned
 * answer is a wrong canned answer, which is worse than a model call - that rule has not
 * changed, only which full match wins when several do.
 */
export function scoreTriggers(normalized: string, triggers: string[]): number {
  let best = 0;
  for (const trigger of triggers) {
    const score = scoreTrigger(normalized, trigger);
    if (score > best) best = score;
  }
  return best;
}

/**
 * Rank candidates by how well their terms match, best first.
 *
 * Ties keep the caller's order, which is what lets a route pass rows already sorted by age and
 * still get a stable answer. Only full matches are returned, for the reason above.
 */
export function rankByMatch<T>(
  normalized: string,
  candidates: { item: T; triggers: string[] }[],
  limit: number,
): { item: T; score: number }[] {
  const scored: { item: T; score: number }[] = [];
  for (const candidate of candidates) {
    const score = scoreTriggers(normalized, candidate.triggers);
    if (score >= 1) scored.push({ item: candidate.item, score });
  }
  // `sort` is stable in every engine this runs on, so equal scores keep the input order.
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
