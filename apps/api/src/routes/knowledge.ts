/*
 * Knowledge: answers this person has already settled, matched by keyword.
 *
 * Entries are handed to the model as context rather than returned verbatim
 * (that is what quick answers are for), so the model can phrase the answer for
 * the question actually asked while still not having to work out the facts.
 *
 * No embeddings. A keyword match over rows this person wrote is a few hundred
 * comparisons and needs no provider; an embedding would put a network call, a
 * second storage table and a billable dependency in front of a lookup that
 * already works. If a corpus ever grows past what this can scan, the match
 * moves behind a search index, not behind an API call.
 */

import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";
import { normalizeForMatch, rankByMatch } from "../services/keyword-match.js";

export const knowledgeRoutes = new Hono();

knowledgeRoutes.use("*", authMiddleware);

const MAX_BODY = 20_000;
const MAX_KEYWORDS = 2_000;

const knowledgeSchema = z.object({
  title: z.string().trim().min(1, "Give the entry a title.").max(200),
  body: z.string().trim().min(1, "Write the answer.").max(MAX_BODY),
  keywords: z.string().trim().max(MAX_KEYWORDS).default(""),
  scope: z.enum(["private", "shared"]).optional(),
  active: z.boolean().optional(),
});

const patchSchema = knowledgeSchema.partial().refine(
  (v) =>
    v.title !== undefined ||
    v.body !== undefined ||
    v.keywords !== undefined ||
    v.scope !== undefined ||
    v.active !== undefined,
  { message: "Nothing to update." },
);

export function parseKeywords(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

function shape(row: {
  id: string;
  title: string;
  body: string;
  keywords: string;
  scope: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    title: row.title,
    body: decryptSafe(row.body) ?? "",
    keywords: row.keywords,
    scope: row.scope,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/* A shared entry is one this person chose to offer to everyone; a private one
 * never leaves their account. Shared rows are visible to every caller, so the
 * read here is the ONE place in this file that is not scoped to `userId`, and
 * it is scoped to `scope: "shared"` instead. */
knowledgeRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  const includeShared = c.req.query("scope") !== "mine";

  const rows = await prisma.knowledgeEntry.findMany({
    where: includeShared ? { OR: [{ userId }, { scope: "shared" }] } : { userId },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  return c.json({
    success: true,
    data: {
      entries: rows
        .map(shape)
        .map((entry, index) => ({ ...entry, mine: rows[index].userId === userId })),
      encryptionAvailable: encryptionAvailable(),
    },
  });
});

knowledgeRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;

  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Knowledge cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = knowledgeSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const row = await prisma.knowledgeEntry.create({
    data: {
      userId,
      title: parsed.data.title,
      body: encrypt(parsed.data.body) as string,
      keywords: parsed.data.keywords,
      scope: parsed.data.scope ?? "private",
      active: parsed.data.active ?? true,
    },
  });

  return c.json({ success: true, data: { ...shape(row), mine: true } }, 201);
});

knowledgeRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.knowledgeEntry.findFirst({
    where: { id, userId },
    select: { id: true },
  });
  if (!existing) {
    /* Shared entries are readable but not editable: someone else's answer is
     * theirs to change. 404 rather than 403, so the response does not confirm
     * that a row someone else owns exists. */
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Knowledge entry not found." } },
      404,
    );
  }

  const parsed = patchSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  if (parsed.data.body !== undefined && !encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Knowledge cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  /*
   * `encrypt` maps an empty string to null and the body column is NOT NULL, so
   * a blank body is a mistake rather than a way to clear the field. Say that
   * instead of writing nothing and reporting success.
   */
  const bodyCipher = parsed.data.body !== undefined ? encrypt(parsed.data.body) : undefined;
  if (parsed.data.body !== undefined && bodyCipher === null) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "A knowledge entry needs a body. Delete the entry instead of blanking it.",
        },
      },
      400,
    );
  }

  const result = await prisma.knowledgeEntry.updateMany({
    where: { id, userId },
    data: {
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      ...(bodyCipher ? { body: bodyCipher } : {}),
      ...(parsed.data.keywords !== undefined ? { keywords: parsed.data.keywords } : {}),
      ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
    },
  });

  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Knowledge entry not found." } },
      404,
    );
  }

  const row = await prisma.knowledgeEntry.findUnique({ where: { id } });
  return c.json({ success: true, data: row ? { ...shape(row), mine: true } : null });
});

knowledgeRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const result = await prisma.knowledgeEntry.deleteMany({ where: { id, userId } });
  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Knowledge entry not found." } },
      404,
    );
  }

  return c.json({ success: true });
});

/* How many entries a message pulls in. Three is a judgement: enough to cover a
 * question that touches a couple of settled facts, few enough that a broad
 * question cannot flood the prompt with answers to questions nobody asked. */
const MAX_MATCHES = 3;

/* An entry is attached to a turn only when something the person typed actually
 * names it. Keywords are matched whole-word (and against simple inflections of
 * themselves) on the same normalized form the quick answers use. */
export async function loadKnowledgeBlock(userId: string, message: string): Promise<string | null> {
  try {
    const trimmed = message.trim();
    if (!trimmed) return null;

    const lower = normalizeForMatch(trimmed);

    const rows = await prisma.knowledgeEntry.findMany({
      where: { active: true, OR: [{ userId }, { scope: "shared" }] },
      orderBy: { createdAt: "desc" },
      take: 500,
      select: { id: true, title: true, body: true, keywords: true },
    });

    /*
     * Ranked, not "the newest three that mention a word".
     *
     * The previous loop took rows newest-first and stopped at three, so a matching entry the
     * person wrote earlier lost to anything newer that shared one keyword - and the model was
     * handed the wrong three facts with no way to know. `rankByMatch` scores by how much of the
     * entry's keyword set the message covers (and how specific that set is), breaking ties on
     * age, so the newest still wins among equals.
     */
    const ranked = rankByMatch(
      lower,
      rows.map((row) => ({ item: row, triggers: parseKeywords(row.keywords) })),
      MAX_MATCHES,
    );

    const matched: { title: string; body: string }[] = [];
    for (const { item: row } of ranked) {
      const body = decryptSafe(row.body);
      if (!body) continue;
      matched.push({ title: row.title, body });
    }

    if (matched.length === 0) return null;

    return [
      "Answers this person has already settled. Use them as the facts for your reply rather than working the answer out again:",
      ...matched.map((m) => `### ${m.title}\n${m.body}`),
    ].join("\n\n");
  } catch {
    return null;
  }
}
