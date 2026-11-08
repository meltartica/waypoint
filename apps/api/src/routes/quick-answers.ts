/*
 * Quick answers: canned replies this person has already written.
 *
 * The point is cost. A question that has one settled answer should not spend a
 * model call every time it is asked, so a quick answer whose trigger matches
 * can be returned verbatim without the gateway ever reaching a provider.
 *
 * `direct` is the switch for that: on (the default) the body IS the reply; off,
 * the body is handed to the model as the answer to elaborate on.
 */

import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";
import { matchesTerm, normalizeForMatch } from "../services/keyword-match.js";

export const quickAnswerRoutes = new Hono();

quickAnswerRoutes.use("*", authMiddleware);

const MAX_TRIGGERS = 2_000;
const MAX_BODY = 8_000;

/* A slash command is typed, so it has to survive being typed: no spaces, no
 * leading slash (the slash is how it is invoked, not part of its name). */
const commandPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const quickAnswerSchema = z.object({
  title: z.string().trim().min(1, "Give the answer a title.").max(200),
  triggers: z.string().trim().max(MAX_TRIGGERS).default(""),
  body: z.string().trim().min(1, "Write the answer.").max(MAX_BODY),
  direct: z.boolean().optional(),
  command: z
    .string()
    .trim()
    .max(32)
    .refine((v) => v === "" || commandPattern.test(v), {
      message: "A command can use letters, numbers, dashes and underscores, and no spaces.",
    })
    .nullable()
    .optional(),
  active: z.boolean().optional(),
});

const patchSchema = quickAnswerSchema.partial().refine(
  (v) =>
    v.title !== undefined ||
    v.triggers !== undefined ||
    v.body !== undefined ||
    v.direct !== undefined ||
    v.command !== undefined ||
    v.active !== undefined,
  { message: "Nothing to update." },
);

/* Triggers are stored as one string because that is how they are typed: a line
 * of comma- or newline-separated phrases. Splitting happens on read. */
export function parseTriggers(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

function shape(row: {
  id: string;
  title: string;
  triggers: string;
  body: string;
  direct: boolean;
  command: string | null;
  uses: number;
  lastUsed: Date | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    title: row.title,
    triggers: row.triggers,
    body: decryptSafe(row.body) ?? "",
    direct: row.direct,
    command: row.command,
    uses: row.uses,
    lastUsed: row.lastUsed,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

quickAnswerRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  const rows = await prisma.quickAnswer.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  return c.json({
    success: true,
    data: {
      quickAnswers: rows.map(shape),
      encryptionAvailable: encryptionAvailable(),
    },
  });
});

quickAnswerRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;

  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Quick answers cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = quickAnswerSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const command = parsed.data.command?.trim() ? parsed.data.command.trim().toLowerCase() : null;

  if (command) {
    const taken = await prisma.quickAnswer.findFirst({
      where: { userId, command },
      select: { id: true },
    });
    if (taken) {
      return c.json(
        {
          success: false,
          error: {
            code: "COMMAND_TAKEN",
            message: `/${command} is already used by another quick answer.`,
          },
        },
        409,
      );
    }
  }

  const row = await prisma.quickAnswer.create({
    data: {
      userId,
      title: parsed.data.title,
      triggers: parsed.data.triggers,
      body: encrypt(parsed.data.body) as string,
      direct: parsed.data.direct ?? true,
      command,
      active: parsed.data.active ?? true,
    },
  });

  return c.json({ success: true, data: shape(row) }, 201);
});

quickAnswerRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.quickAnswer.findFirst({
    where: { id, userId },
    select: { id: true },
  });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Quick answer not found." } },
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
            "Quick answers cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const command =
    parsed.data.command === undefined
      ? undefined
      : parsed.data.command?.trim()
        ? parsed.data.command.trim().toLowerCase()
        : null;

  if (command) {
    const taken = await prisma.quickAnswer.findFirst({
      where: { userId, command, id: { not: id } },
      select: { id: true },
    });
    if (taken) {
      return c.json(
        {
          success: false,
          error: {
            code: "COMMAND_TAKEN",
            message: `/${command} is already used by another quick answer.`,
          },
        },
        409,
      );
    }
  }

  /*
   * `encrypt` maps an empty string to null and the body column is NOT NULL, so
   * a blank answer is a mistake rather than a way to clear the field.
   */
  const bodyCipher = parsed.data.body !== undefined ? encrypt(parsed.data.body) : undefined;
  if (parsed.data.body !== undefined && bodyCipher === null) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "A quick answer needs a body. Delete it instead of blanking it.",
        },
      },
      400,
    );
  }

  const result = await prisma.quickAnswer.updateMany({
    where: { id, userId },
    data: {
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      ...(parsed.data.triggers !== undefined ? { triggers: parsed.data.triggers } : {}),
      ...(bodyCipher ? { body: bodyCipher } : {}),
      ...(parsed.data.direct !== undefined ? { direct: parsed.data.direct } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
    },
  });

  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Quick answer not found." } },
      404,
    );
  }

  const row = await prisma.quickAnswer.findUnique({ where: { id } });
  return c.json({ success: true, data: row ? shape(row) : null });
});

quickAnswerRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const result = await prisma.quickAnswer.deleteMany({ where: { id, userId } });
  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Quick answer not found." } },
      404,
    );
  }

  return c.json({ success: true });
});

/*
 * Match a message against this person's quick answers.
 *
 * Deliberately literal: a trigger matches when the message contains it as a
 * word (or as the stem of one - see `services/keyword-match.ts`). No fuzzy
 * matching, because a wrong canned answer is worse than a model call, and no
 * scoring, because the person wrote the triggers and the first one that matches
 * is the one they meant.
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

    for (const row of rows) {
      const triggers = parseTriggers(row.triggers);
      if (triggers.length === 0) continue;
      if (!triggers.some((trigger) => matchesTerm(lower, trigger))) continue;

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
