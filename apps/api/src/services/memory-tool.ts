/**
 * The `remember` tool: the one place a model is told what is worth remembering.
 *
 * Memories were already read into every prompt, but nothing could WRITE one from a
 * conversation - `source: "chat"` existed in the schema with no producer. That left the
 * feature half-connected: a person could add a fact by hand, and a model could act on it,
 * but the model could never record what it learned.
 *
 * The description below is the guidance, and it is deliberately a list of tests rather than
 * an adjective. "Remember useful things" produces a memory per turn; "a fact that will
 * still be true next month, that changes how a later answer should be written" produces
 * three a week. The negative half matters as much: a summary of the conversation, something
 * the user just said in passing, or a credential are all things a model will save if nobody
 * tells it not to.
 *
 * Containment: a memory is text, scoped to the caller, capped at 1000 characters and
 * encrypted like every other person-shaped field. It cannot reach another account, and it
 * never executes anything.
 */
import { prisma } from "./prisma.js";
import { logger } from "@waypoint/utils";
import { encrypt, encryptionAvailable } from "./personal-crypto.js";

/** Mirrors the route's cap: a memory is a sentence or two, not a document. */
const MAX_CONTENT = 1_000;

/** How many memories one conversation may add, so a loop cannot fill the table. */
const MAX_PER_CONVERSATION = 20;

export interface RememberResult {
  ok: boolean;
  /** What the model is told afterwards. */
  message: string;
}

/**
 * Save one memory for the caller.
 *
 * Never throws: a missing key, a duplicate or a capped conversation all come back as a
 * message the model can act on, because failing the turn over a background note would be
 * the wrong trade.
 */
export async function remember(
  caller: { userId: string },
  args: { content?: unknown; conversationId?: string | null },
): Promise<RememberResult> {
  const content = String(args.content ?? "").trim();
  if (!content) return { ok: false, message: "Nothing to remember: write one sentence." };
  if (content.length > MAX_CONTENT) {
    return { ok: false, message: `Too long. Keep a memory under ${MAX_CONTENT} characters.` };
  }
  if (!encryptionAvailable()) {
    // The same refusal the route makes: without a key nothing here can be stored safely.
    return { ok: false, message: "Memory is disabled on this gateway (no encryption key)." };
  }

  const conversationId = args.conversationId ?? null;

  /*
   * Duplicates are checked on the PLAINTEXT of the caller's own rows, which means
   * decrypting them - cheap at this size, and the only way to answer "is this already
   * known?" without a searchable index over ciphertext.
   */
  const existing = await prisma.memory.findMany({
    where: { userId: caller.userId, active: true },
    select: { id: true, content: true, conversationId: true },
  });

  if (conversationId) {
    const fromThisConversation = existing.filter((row) => row.conversationId === conversationId).length;
    if (fromThisConversation >= MAX_PER_CONVERSATION) {
      return { ok: false, message: "This conversation has saved as many memories as it may." };
    }
  }

  const { decryptSafe } = await import("./personal-crypto.js");
  const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  const wanted = normalise(content);
  for (const row of existing) {
    const known = decryptSafe(row.content);
    if (known && normalise(known) === wanted) {
      return { ok: true, message: "Already remembered. Nothing was added." };
    }
  }

  await prisma.memory.create({
    data: {
      userId: caller.userId,
      content: encrypt(content) as string,
      source: "chat",
      conversationId,
      active: true,
    },
  });
  logger.info(`Memory saved from a chat for ${caller.userId} (${content.length} chars)`);
  return { ok: true, message: "Remembered. It is listed under Settings, Memory, and can be switched off there." };
}

/**
 * The tool, and the guidance.
 *
 * Three positive tests and three exclusions, in the model's own terms. The wording is the
 * feature: a tool called "remember" with no criteria is a model that saves a summary of
 * every turn.
 */
export const REMEMBER_TOOL = {
  name: "remember",
  description:
    "Save one durable fact about the person you are talking to, so a later conversation can " +
    "use it. Call it ONLY when the fact passes all three tests: (1) it will still be true " +
    "next month, (2) it changes how a later answer should be written, and (3) the person " +
    "told you rather than you inferring it. Good: a lasting preference ('explain in British " +
    "spelling', 'always show the command before the reasoning'), a fixed constraint ('we " +
    "deploy on Fridays and cannot change that'), an ongoing project and its stack. Bad: a " +
    "summary of this conversation, anything transient ('they are debugging X right now'), " +
    "anything you guessed, and anything already remembered. NEVER save secrets, credentials, " +
    "keys, addresses, or health and financial details. Write one sentence, in the third " +
    "person, that reads correctly without this conversation ('Prefers Postgres over MySQL for " +
    "new services.'). If nothing qualifies, save nothing and say nothing about it.",
  parameters: {
    type: "object" as const,
    properties: {
      content: {
        type: "string",
        description: "One sentence, third person, understandable on its own.",
      },
    },
    required: ["content"],
  },
};
