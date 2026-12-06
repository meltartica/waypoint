/**
 * "Learn from my conversations": the automatic half of memory.
 *
 * The `remember` tool lets a MODEL decide, mid-turn, that something is worth keeping. That is
 * cheap (no extra call) and easy to get wrong the other way - the model is busy answering, so
 * it saves what is salient rather than what is durable, and a turn spent on a hard question
 * often ends with nothing saved at all.
 *
 * This is the other design: after the turn, one short call whose ONLY job is extraction. It
 * sees the exchange, is given the tests a fact has to pass, and returns nothing at all when
 * nothing qualifies - which is the common case and the reason the prompt spends most of its
 * words on what NOT to save.
 *
 * Three things keep it honest:
 *
 *  - **Off by default, per user.** It costs a call per turn, which is a decision the person
 *    paying makes, not one the gateway makes for them.
 *  - **Deduped against what is already stored**, using the same keyword scorer the prompt uses.
 *    A model that re-saves the same fact every turn would otherwise fill the list with
 *    paraphrases of one sentence.
 *  - **Capped.** Per turn, per user, and by length: this path can write to the database without
 *    anybody watching, so every bound is enforced here rather than trusted to the model.
 */
import { prisma } from "./prisma.js";
import { logger } from "@waypoint/utils";
import { encrypt, decryptSafe, encryptionAvailable } from "./personal-crypto.js";
import { normalizeForMatch, scoreTriggers } from "./keyword-match.js";
import { providerService } from "./provider.js";
import type { ChatRequest } from "@waypoint/types";

/** One sentence per memory, matching the route and the `remember` tool. */
const MAX_CONTENT = 1_000;

/** At most two facts per turn: more than that is a summary, not a memory. */
const MAX_PER_TURN = 2;

/** A hard ceiling per account, so an enabled toggle cannot grow without bound. */
const MAX_PER_USER = 200;

/** How much of the exchange the extractor sees. The tail is what carries the facts. */
const MAX_TRANSCRIPT_CHARS = 6_000;

/** Similarity at or above this is the same memory said differently. */
const DUPLICATE_SCORE = 0.75;

/**
 * The extraction prompt.
 *
 * Written as tests rather than adjectives for the same reason `remember`'s description is: a
 * model told to "extract useful facts" returns a summary of the conversation, and a summary is
 * the one thing that is worse than nothing here.
 */
const SYSTEM_PROMPT = [
  "You extract durable facts about the user from a conversation. You are not answering it.",
  "Return at most two facts, one per line, each starting with '- '.",
  "A fact qualifies only when all three hold: (1) it will still be true next month,",
  "(2) it changes how a later answer should be written, and (3) the user said it",
  "themselves rather than the assistant guessing or summarising them.",
  "Good: a lasting preference, a fixed constraint, an ongoing project and its stack.",
  "Bad: anything transient, anything from this conversation's subject matter, any",
  "restatement of the question, anything the assistant suggested.",
  "Never include names, emails, addresses, credentials, keys, or health and financial",
  "details. Write each fact in the third person, as one sentence that reads correctly",
  "with no conversation around it.",
  "If nothing qualifies, return nothing at all. Returning nothing is the normal answer.",
].join(" ");

export interface CaptureArgs {
  userId: string;
  /** The model that served the turn: the extractor reuses it rather than picking its own. */
  provider: string;
  model: string;
  /** The user's message and the answer's text, in that order. */
  prompt: string;
  answer: string;
  conversationId?: string | null;
}

/**
 * Whether this turn should trigger an extraction pass at all.
 *
 * Read separately from `captureMemories` so the caller can skip the work (and the promise) in
 * the common case: off is the default, and a gateway that ran one query per turn to discover
 * that would have paid for the feature nobody enabled.
 */
export async function wantsAutoCapture(userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  if (!encryptionAvailable()) return false;
  try {
    const row = await prisma.userPersonalization.findUnique({
      where: { userId },
      select: { autoCapture: true, enabled: true },
    });
    // `enabled` is the master switch for the whole person block: with it off nothing reads the
    // memories, so writing them would be the "control with no reader" this repo keeps finding.
    return Boolean(row?.autoCapture && row.enabled);
  } catch {
    return false;
  }
}

/**
 * Run the extraction pass and store what survives.
 *
 * Never throws: it runs after the user already has their answer, and a failed background write
 * must not surface as a failed turn. Returns how many memories were stored, which is what the
 * tests assert on.
 */
export async function captureMemories(args: CaptureArgs): Promise<number> {
  try {
    if (!(await wantsAutoCapture(args.userId))) return 0;

    const transcript = [
      `User: ${args.prompt}`.slice(0, MAX_TRANSCRIPT_CHARS),
      `Assistant: ${args.answer}`.slice(0, MAX_TRANSCRIPT_CHARS),
    ].join("\n\n");

    /*
     * A plain `ChatRequest` against the model that served the turn: no tools, no MCP, no
     * person block. Routing still narrows the pool, so the extractor goes to a provider that
     * actually lists this model rather than failing over half the catalogue.
     */
    const request: ChatRequest = {
      model: args.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: transcript },
      ],
      maxTokens: 200,
      temperature: 0,
    };

    /*
     * The caller is the person the fact is about, so tenant scope and routing policy apply
     * exactly as they did to the turn (a tenant's extraction must not reach the shared pool's
     * accounts when the turn could not), and the extra call lands in their usage under the same
     * attribution. No gateway key: this is the dashboard's own work, not a key-holder's.
     */
    const response = await providerService.chat(
      { userId: args.userId, userAgent: "Waypoint-MemoryCapture/1.0" },
      request,
    );
    const text = (response.content ?? "").trim();
    if (!text) return 0;

    const candidates = parseCandidates(text);

    if (candidates.length === 0) return 0;

    const existing = await prisma.memory.findMany({
      where: { userId: args.userId },
      select: { content: true },
    });
    if (existing.length >= MAX_PER_USER) return 0;

    const known = existing.map((row) => decryptSafe(row.content) ?? "").filter(Boolean);

    let stored = 0;
    for (const candidate of candidates) {
      if (isDuplicateMemory(candidate, known)) continue;
      await prisma.memory.create({
        data: {
          userId: args.userId,
          content: encrypt(candidate)!,
          source: "auto",
          conversationId: args.conversationId ?? null,
        },
      });
      // Added to the list immediately, so two candidates from one turn cannot both be stored
      // when they are the same fact phrased twice.
      known.push(candidate);
      stored += 1;
    }

    return stored;
  } catch (err: any) {
    logger.warn(`memory capture failed: ${err?.message ?? err}`);
    return 0;
  }
}

/**
 * The facts in an extraction answer: bullet-tolerant, capped, and nothing else.
 *
 * A model that ignores "one per line, start with - " still returns lines, and failing the whole
 * pass over a stray asterisk would make the feature feel broken in a way nobody can debug. The
 * cap is the part that matters: two facts per turn is the difference between a memory and a
 * transcript.
 */
export function parseCandidates(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
    .filter((line) => line.length > 0 && line.length <= MAX_CONTENT)
    .slice(0, MAX_PER_TURN);
}

/**
 * Whether a candidate repeats something already stored.
 *
 * Scored the same way the prompt retrieves memories - shared keyword logic, so "duplicate" and
 * "relevant" cannot drift into two different notions of sameness. A paraphrase ("prefers
 * Postgres" vs "prefers Postgres for new services") scores high because most terms join, and
 * two unrelated facts about Postgres score low because the stopwords are dropped.
 */
export function isDuplicateMemory(candidate: string, known: string[]): boolean {
  if (known.length === 0) return false;
  const normalized = normalizeForMatch(candidate);
  for (const existing of known) {
    if (scoreTriggers(normalized, [existing]) >= DUPLICATE_SCORE) return true;
  }
  return false;
}
