/**
 * Matching a message against a person's quick answers.
 *
 * Split out of the route for the file budget, and it is the honest seam: the route owns the
 * CRUD, and this owns one decision - "did the person's own words ask for a canned answer" -
 * which four protocol surfaces call and none of them should re-implement.
 */
import { prisma } from "./prisma.js";
import { decryptSafe } from "./personal-crypto.js";
import { normalizeForMatch, rankByMatch } from "./keyword-match.js";

/** Triggers are one per line or comma-separated; the route validates the same shape on write. */
function parseTriggers(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((trigger) => trigger.trim().toLowerCase())
    .filter(Boolean);
}

/*
 * Deliberately literal: a trigger matches when the message contains it as a word (or as the stem
 * of one - see `services/keyword-match.ts`), and only a FULL trigger match qualifies. No fuzzy
 * matching, because a wrong canned answer is worse than a model call. Among full matches the
 * most specific trigger wins, which is the one the person meant.
 */
export async function matchQuickAnswer(
  userId: string,
  message: string,
): Promise<{ id: string; body: string; direct: boolean; title: string } | null> {
  try {
    const trimmed = message.trim();
    if (!trimmed) return null;

    const lower = normalizeForMatch(trimmed);

    /* A typed slash command wins outright: it is an explicit request, not a
     * phrase that happened to appear in a sentence. */
    const command = trimmed.match(/^\/([a-z0-9_-]+)\s*$/i)?.[1]?.toLowerCase();
    if (command) {
      const row = await prisma.quickAnswer.findFirst({
        where: { userId, command, active: true },
      });
      if (row) {
        const body = decryptSafe(row.body);
        if (body) return { id: row.id, body, direct: row.direct, title: row.title };
      }
    }

    const rows = await prisma.quickAnswer.findMany({
      where: { userId, active: true },
      orderBy: { createdAt: "asc" },
      take: 200,
    });

    /*
     * The BEST trigger wins, not the oldest one that happened to match.
     *
     * This used to return the first row (ordered by age) whose trigger appeared anywhere in the
     * message, so once a library had more than a few entries, "where do we deploy the api" was
     * answered by an "api" entry created earlier rather than the "deploy api" one written for
     * it. `rankByMatch` scores by how much of the trigger matched and breaks ties on age, so a
     * single-entry library behaves exactly as before and a large one stops answering the
     * wrong question. Only full matches qualify - a canned answer is only worth its cost when
     * the person's own words say that yes, this is the thing.
     */
    const ranked = rankByMatch(
      lower,
      rows.map((row) => ({ item: row, triggers: parseTriggers(row.triggers) })),
      rows.length,
    );

    for (const { item: row } of ranked) {
      const body = decryptSafe(row.body);
      if (!body) continue;
      return { id: row.id, body, direct: row.direct, title: row.title };
    }

    return null;
  } catch {
    return null;
  }
}

export async function recordQuickAnswerUse(id: string): Promise<void> {
  try {
    await prisma.quickAnswer.updateMany({
      where: { id },
      data: { uses: { increment: 1 }, lastUsed: new Date() },
    });
  } catch {
    /* A usage counter is not worth failing a request over. */
  }
}
