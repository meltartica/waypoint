/**
 * A title for a conversation, written by the model that answered it.
 *
 * The heuristic (`titleFrom`) gave every chat the same name: it is built for the
 * `POST /conversations/:id/messages` path, and the chat shell no longer uses that path - it starts a
 * RUN, which appended the user's turn and never titled anything, so every conversation stayed "New
 * chat". Even where it did run, a rule that trims the question to its first few words produces "Search
 * me latest LTT video" where a model produces "Linus Tech Tips: latest upload".
 *
 * So: one small call after the first answer, reusing the model that served the turn (routing and
 * pricing already resolved, no second guessing), with a fallback to the heuristic whenever the call
 * fails, says nothing useful, or returns something a title cannot be.
 */
import { logger } from "@waypoint/utils";
import { prisma } from "./prisma.js";
import { headline, titleFrom } from "./conversation-text.js";
import { providerService, type Caller } from "./provider.js";
import type { ChatRequest } from "@waypoint/types";

/** Titles are labels, not summaries. Beyond this the sidebar truncates anyway. */
const MAX_TITLE = 60;

const SYSTEM_PROMPT = [
  "Write a title for the conversation below.",
  "Rules: 3 to 6 words, no quotes, no trailing period, no 'Chat about' or 'Conversation about'.",
  "Name the subject concretely ('Linus Tech Tips latest upload', 'Postgres index bloat'), not the",
  "request ('Asks for a video'). Answer with the title alone, on one line.",
].join(" ");

/**
 * Clean up what a model returns into something a sidebar row can hold.
 *
 * Returns null when nothing usable is left, so the caller keeps the heuristic rather than writing an
 * empty or nonsense title.
 */
export function sanitizeTitle(raw: string): string | null {
  const first = raw.trim().split("\n")[0] ?? "";
  const flat = headline(first)
    .replace(/^["'“”„]+|["'“”„]+$/g, "")
    .replace(/^(title|conversation)\s*:\s*/i, "")
    .replace(/[.!…]+$/, "")
    .trim();

  if (flat.length < 3) return null;
  // A model that answered with a paragraph, a refusal or the whole prompt is not a title.
  if (flat.length > MAX_TITLE * 2) return null;
  return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE).trim()}…` : flat;
}

export interface TitleArgs {
  /** The model that served the turn: the title call reuses it rather than picking its own. */
  model: string;
  prompt: string;
  answer: string;
  /** The caller, so tenant scope and attribution match the turn that produced it. */
  caller: Caller;
}

/**
 * The model's title, or null.
 *
 * Never throws: a title is a label on a conversation that already succeeded, and failing one because
 * the naming call timed out would be the tail wagging the dog.
 */
export async function generateTitle(args: TitleArgs): Promise<string | null> {
  const prompt = args.prompt.trim();
  const answer = args.answer.trim();
  if (!prompt) return null;

  try {
    const request: ChatRequest = {
      model: args.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        // Bounded: a title needs the shape of the exchange, not the whole transcript.
        { role: "user", content: `Question: ${prompt.slice(0, 1_500)}\n\nAnswer: ${answer.slice(0, 1_500)}` },
      ],
      /*
       * 200, not 24. Measured: a reasoning-capable model (gpt-oss on groq) spends a short budget on
       * its reasoning pass and returns EMPTY content at 24 and even 80 tokens; the title only appears
       * once there is room for the thought and the words. The call is one short exchange, so the
       * ceiling costs a fraction of a cent and prevents the silent "no title" case.
       */
      maxTokens: 200,
      temperature: 0.2,
    };
    const response = await providerService.chat(args.caller, request);
    return sanitizeTitle(response.content ?? "");
  } catch (err: any) {
    logger.warn(`conversation title generation failed: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * The title for a conversation whose first answer just landed.
 *
 * Only the FIRST turn names the thread, and only while the default title is still in place: a rename is
 * the user's, and a later message must never retitle the conversation under them. Both conditions are
 * read from the database rather than remembered in the run, so a run that outlived a rename still does
 * the right thing.
 */
export async function titleForRun(args: {
  caller: Caller;
  conversationId: string;
  model: string | undefined;
  messages: ChatRequest["messages"] | undefined;
  answer: string;
}): Promise<string | null> {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: args.conversationId },
      select: { title: true, _count: { select: { messages: true } } },
    });
    if (!conversation || conversation.title !== "New chat") return null;
    // Two rows: the user's turn and this answer. Anything more means a previous turn already named it.
    if (conversation._count.messages > 2) return null;

    const prompt = String(
      [...(args.messages ?? [])].reverse().find((message) => message.role === "user")?.content ?? "",
    );
    const generated = args.model ? await generateTitle({ model: args.model, prompt, answer: args.answer, caller: args.caller }) : null;
    return generated ?? fallbackTitle(prompt, args.answer) ?? null;
  } catch {
    return null;
  }
}

/** What the title falls back to when the model cannot be asked: the same rule the direct path uses. */
export function fallbackTitle(prompt: string, answer: string): string {
  return titleFrom(prompt, answer);
}
