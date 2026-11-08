/*
 * Memory: facts the assistant has learned about this person, kept as rows
 * rather than one growing paragraph.
 *
 * Rows because memory is something a person manages. A single paragraph can
 * only be read or erased; a list can be edited one fact at a time, switched
 * off when it stops being true, and attributed back to the conversation it
 * came from.
 *
 * Every row is scoped by `userId` in BOTH the read and the write `where`, the
 * same rule the conversation routes follow: there is no code path here that
 * can forget whose memory it is touching.
 */

import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";

export const memoryRoutes = new Hono();

memoryRoutes.use("*", authMiddleware);

/*
 * A memory is a sentence or two, not a document. The cap is generous enough
 * for a paragraph and small enough that a runaway client cannot turn the
 * table into free storage.
 */
const MAX_CONTENT = 1_000;

const memorySchema = z.object({
  content: z.string().trim().min(1, "Write something to remember.").max(MAX_CONTENT),
  source: z.enum(["manual", "chat"]).optional(),
  conversationId: z.string().nullable().optional(),
  active: z.boolean().optional(),
});

const patchSchema = memorySchema.partial().refine(
  (v) =>
    v.content !== undefined ||
    v.source !== undefined ||
    v.conversationId !== undefined ||
    v.active !== undefined,
  { message: "Nothing to update." },
);

/* Decryption is best-effort on read: one unreadable row must not take down the
 * whole list, and a row that fails to decrypt is indistinguishable from one the
 * person never wrote. */
function shape(row: {
  id: string;
  content: string;
  source: string;
  conversationId: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    content: decryptSafe(row.content) ?? "",
    source: row.source,
    conversationId: row.conversationId,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

memoryRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  const rows = await prisma.memory.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  return c.json({
    success: true,
    data: {
      memories: rows.map(shape),
      encryptionAvailable: encryptionAvailable(),
    },
  });
});

memoryRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;

  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Memory cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = memorySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const row = await prisma.memory.create({
    data: {
      userId,
      content: encrypt(parsed.data.content) as string,
      source: parsed.data.source ?? "manual",
      conversationId: parsed.data.conversationId ?? null,
      active: parsed.data.active ?? true,
    },
  });

  return c.json({ success: true, data: shape(row) }, 201);
});

memoryRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.memory.findFirst({ where: { id, userId }, select: { id: true } });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Memory not found." } },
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

  if (parsed.data.content !== undefined && !encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Memory cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  /*
   * `encrypt` maps an empty string to null and the content column is NOT NULL,
   * so a blank memory is a mistake rather than a way to clear the field.
   */
  const contentCipher = parsed.data.content !== undefined ? encrypt(parsed.data.content) : undefined;
  if (parsed.data.content !== undefined && contentCipher === null) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "A memory needs some text. Forget it instead of blanking it.",
        },
      },
      400,
    );
  }

  /* updateMany, not update: the ownership filter has to apply to the WRITE
   * itself, or a guessed id could edit someone else's memory. */
  const result = await prisma.memory.updateMany({
    where: { id, userId },
    data: {
      ...(contentCipher ? { content: contentCipher } : {}),
      ...(parsed.data.source !== undefined ? { source: parsed.data.source } : {}),
      ...(parsed.data.conversationId !== undefined
        ? { conversationId: parsed.data.conversationId }
        : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
    },
  });

  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Memory not found." } },
      404,
    );
  }

  const row = await prisma.memory.findUnique({ where: { id } });
  return c.json({ success: true, data: row ? shape(row) : null });
});

memoryRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const result = await prisma.memory.deleteMany({ where: { id, userId } });
  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Memory not found." } },
      404,
    );
  }

  return c.json({ success: true });
});

memoryRoutes.delete("/", async (c) => {
  const userId = c.get("userId") as string;
  const result = await prisma.memory.deleteMany({ where: { userId } });
  return c.json({ success: true, data: { removed: result.count } });
});

/* The prompt fragment for a turn. Active rows only: a memory switched off is
 * one the person decided was wrong or no longer theirs, and feeding it back
 * would make the switch a lie. */
export async function loadMemoryBlock(userId: string): Promise<string | null> {
  try {
    const rows = await prisma.memory.findMany({
      where: { userId, active: true },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: { content: true },
    });

    const facts = rows.map((row) => decryptSafe(row.content)).filter((v): v is string => !!v);
    if (facts.length === 0) return null;

    return [
      "Things you remember about this person from earlier conversations:",
      ...facts.map((fact) => `- ${fact}`),
      "Treat these as background. Do not list them back unless asked.",
    ].join("\n");
  } catch {
    return null;
  }
}
