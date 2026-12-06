/**
 * `knowledge_search`: the model asks its own question.
 *
 * The knowledge block is a PREFIX match - the person writes keywords, and an entry whose
 * keywords appear in the message is prepended to the prompt. That is right for "answer this
 * from what I already settled" and useless for "look through what I know", because the model
 * never gets to say what it is looking for: it receives whatever the first three keyword hits
 * happened to be, and a question phrased differently from the keywords finds nothing at all.
 *
 * This tool inverts it. The model reads the titles it is offered nothing about and asks, in its
 * own words, what it needs; the gateway searches the person's entries and returns the ranked
 * few. It is the difference between "your notes were consulted" and "you can look things up".
 *
 * Postgres cannot do the ranking here: every entry body is AES-256-GCM ciphertext (see
 * `personal-crypto.ts`), so `to_tsvector` would index nothing an attacker could not already
 * read. The search therefore loads the caller's (and shared) entries, decrypts them, and ranks
 * with the same scorer the keyword block uses - bounded at 500 rows, which is the same ceiling
 * that block already pays per turn.
 */
import { prisma } from "./prisma.js";
import { decryptSafe } from "./personal-crypto.js";
import { normalizeForMatch, rankByMatch, triggerTerms } from "./keyword-match.js";

/** How many entries a search returns. Enough to synthesise, few enough to stay out of the way. */
const MAX_RESULTS = 6;

/** Same ceiling as the prompt-side block: the search is not a way around the row budget. */
const MAX_SCAN = 500;

/** Characters of body per result. The model can ask again for a narrower slice. */
const MAX_BODY = 1_200;

export const KNOWLEDGE_SEARCH_TOOL = {
  name: "knowledge_search",
  description:
    "Search the notes this person has saved for themselves and get back the few that match, " +
    "with their full text. Use it when the answer depends on something specific to this person, " +
    "their team or their projects, and when the notes were not already given to you: 'what did " +
    "we decide about the database', 'what is our deploy process', 'who owns billing'. Search " +
    "with the words that would appear in the note, not a whole sentence. If nothing is saved, " +
    "the answer says so - do not invent what the notes contain, and do not search twice with " +
    "the same query.",
  parameters: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description: "Words to look for, e.g. 'database migration', 'deploy process'.",
      },
    },
    required: ["query"],
  },
};

export interface KnowledgeSearchResult {
  ok: boolean;
  /** What the model is told: either the entries, or why there are none. */
  message: string;
}

/**
 * Search this person's knowledge, shared entries included.
 *
 * Never throws and never returns an empty string: "nothing saved matches" has to arrive as a
 * result the model can speak from, or it fills the gap with an invented fact - which is the one
 * failure mode this feature exists to prevent.
 */
export async function searchKnowledge(
  caller: { userId: string },
  args: { query?: unknown },
): Promise<KnowledgeSearchResult> {
  const query = String(args.query ?? "").trim();
  if (!query) return { ok: false, message: "A query is required: the words you are looking for." };

  try {
    const rows = await prisma.knowledgeEntry.findMany({
      where: { active: true, OR: [{ userId: caller.userId }, { scope: "shared" }] },
      orderBy: { createdAt: "desc" },
      take: MAX_SCAN,
      select: { id: true, title: true, body: true, keywords: true },
    });

    if (rows.length === 0) {
      return { ok: false, message: "This person has no saved notes, so there is nothing to search." };
    }

    /*
     * An entry is a candidate when its KEYWORDS match the query, and a query is what the model
     * asked for - often a phrase like "how we deploy". Keywords are the person's own index, so
     * they stay the primary signal; the title is the fallback for an entry saved without any,
     * because a note titled "Deploy process" should still be findable by "deploy".
     */
    const normalized = normalizeForMatch(query);
    const ranked = rankByMatch(
      normalized,
      rows.map((row) => {
        const keywords = parseTriggerField(row.keywords);
        return { item: row, triggers: keywords.length > 0 ? keywords : [row.title] };
      }),
      MAX_RESULTS,
    );

    /*
     * A query of words the keywords do not literally contain is common - the model asks "how do
     * we deploy" and the note is keyworded "deploy process". Rather than return nothing, fall
     * back to a term-overlap pass over titles and keywords, which is the cheap half of what a
     * search index would do. Still no fuzzy matching: a term has to appear as a word.
     */
    const candidates =
      ranked.length > 0
        ? ranked
        : rows
            .map((row) => ({
              item: row,
              score: overlapScore(normalized, `${row.title} ${row.keywords}`),
            }))
            .filter((candidate) => candidate.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_RESULTS);

    if (candidates.length === 0) {
      return {
        ok: false,
        message: `No saved note matches "${query}". Say you do not have a note on it rather than guessing.`,
      };
    }

    const lines: string[] = [];
    for (const { item: row } of candidates) {
      const body = decryptSafe(row.body);
      if (!body) continue;
      const trimmed = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n[truncated]` : body;
      lines.push(`### ${row.title}\n${trimmed}`);
    }

    if (lines.length === 0) {
      return { ok: false, message: "Nothing saved could be read back. Tell the person the note is unreadable." };
    }

    return {
      ok: true,
      message: [
        lines.length === 1
          ? `The note this person saved that matches "${query}":`
          : `The ${lines.length} notes this person saved that match "${query}":`,
        ...lines,
      ].join("\n\n"),
    };
  } catch {
    return { ok: false, message: "The note search failed. Answer without the notes and say you could not check them." };
  }
}

/** `knowledge_search` is advertised only when there is something to search. */
export async function hasKnowledge(userId: string): Promise<boolean> {
  try {
    const row = await prisma.knowledgeEntry.findFirst({
      where: { active: true, OR: [{ userId }, { scope: "shared" }] },
      select: { id: true },
    });
    return row !== null;
  } catch {
    // A failed check means no tool, which only costs the model a capability it may not need.
    return false;
  }
}

function parseTriggerField(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Fraction of the query's content words that appear in `text`.
 *
 * Deliberately small: this is the fallback when the keyword index missed, not a ranking model.
 * It exists so "how do we deploy" finds a note keyworded "deploy process" instead of the search
 * claiming there is nothing.
 */
function overlapScore(normalized: string, text: string): number {
  const terms = triggerTerms(normalized);
  if (terms.length === 0) return 0;
  const haystack = normalizeForMatch(text);
  const hits = terms.filter((term) => haystack.includes(term)).length;
  return hits / terms.length;
}
