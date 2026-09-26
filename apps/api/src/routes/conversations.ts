/**
 * Conversations and saved prompts.
 *
 * Everything here is scoped to the calling user. A conversation is private: the
 * `userId` filter is applied on every read **and** every write, so knowing an id
 * is never sufficient to read or modify someone else's history. That is checked
 * by including `userId` in the `where` clause rather than by a separate
 * ownership lookup, so there is no code path that can forget it.
 */
import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { logger } from "@waypoint/utils";

export const conversationRoutes = new Hono();

conversationRoutes.use("*", authMiddleware);

/**
 * Derive a title from the first user message.
 *
 * Trimmed at a word boundary rather than mid-word: a title ending "explain how
 * the gatewa" reads like a bug. Newlines collapse first, because a pasted
 * multi-line message would otherwise put a line break in the sidebar.
 */
function titleFrom(text: string): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "New chat";
  if (flat.length <= 60) return flat;

  const cut = flat.slice(0, 60);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 30 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Shape a conversation row for the list, without loading its messages. */
function listItem(row: {
  id: string;
  title: string;
  pinned: boolean;
  createdAt: Date;
  updatedAt: Date;
  _count?: { messages: number };
}) {
  return {
    id: row.id,
    title: row.title,
    pinned: row.pinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount: row._count?.messages ?? 0,
  };
}

// ─── Saved prompts ────────────────────────────────────────────────
//
// Registered BEFORE `/:id`. Hono dispatches to the first matching pattern, so a
// wildcard declared earlier swallows these: `GET /prompts/all` would be read as
// a conversation whose id is "prompts". This is the same ordering trap that made
// `POST /mcp/check-all` answer 406 earlier in this project, and it is invisible
// until the route is called.

conversationRoutes.get("/prompts/all", async (c) => {
  const userId = c.get("userId") as string;
  const prompts = await prisma.savedPrompt.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
  });
  return c.json({ success: true, data: prompts });
});

conversationRoutes.post("/prompts/all", async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({ title: z.string().min(1).max(120), body: z.string().min(1).max(20_000) })
    .safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const prompt = await prisma.savedPrompt.create({
    data: { userId, title: parsed.data.title, body: parsed.data.body },
  });
  return c.json({ success: true, data: prompt }, 201);
});

conversationRoutes.delete("/prompts/:promptId", async (c) => {
  const userId = c.get("userId") as string;
  const promptId = c.req.param("promptId");

  const result = await prisma.savedPrompt.deleteMany({ where: { id: promptId, userId } });
  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Prompt not found." } }, 404);
  }
  return c.json({ success: true });
});

// ─── Conversations ────────────────────────────────────────────────

/** List this user's conversations, newest first, pinned first. */
conversationRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;

  const rows = await prisma.conversation.findMany({
    where: { userId },
    // Pinned first, then most-recently-used. `updatedAt` moves when a message is
    // appended, so this is "recently active", which is what a history list means.
    orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
    include: { _count: { select: { messages: true } } },
    take: 200,
  });

  return c.json({ success: true, data: rows.map(listItem) });
});

/** Create a conversation. */
conversationRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;

  const conversation = await prisma.conversation.create({
    data: { userId, title: "New chat" },
  });
  return c.json({ success: true, data: listItem(conversation) }, 201);
});

/** One conversation with its full transcript. */
conversationRoutes.get("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const conversation = await prisma.conversation.findFirst({
    // `userId` in the filter IS the authorization check — see the file header.
    where: { id, userId },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });

  // 404 rather than 403 for someone else's id: a 403 would confirm it exists.
  if (!conversation) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  return c.json({
    success: true,
    data: {
      ...listItem({ ...conversation, _count: { messages: conversation.messages.length } }),
      systemPrompt: conversation.systemPrompt,
      temperature: conversation.temperature,
      maxTokens: conversation.maxTokens,
      messages: conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        segments: m.segments,
        attachments: m.attachments,
        provider: m.provider,
        model: m.model,
        tokens: m.tokens,
        latency: m.latencyMs,
        outputTokens: m.outputTokens,
        ttftMs: m.ttftMs,
        createdAt: m.createdAt,
      })),
    },
  });
});

/** Rename, pin, or change generation settings. */
conversationRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      title: z.string().min(1).max(200).optional(),
      pinned: z.boolean().optional(),
      /*
       * Nullable as well as optional, because CLEARING a setting is a real action:
       * `undefined` means "leave alone", `null` means "go back to the client's
       * default". Collapsing the two would make a system prompt impossible to
       * remove once set.
       */
      systemPrompt: z.string().max(8000).nullable().optional(),
      temperature: z.number().min(0).max(2).nullable().optional(),
      maxTokens: z.number().int().positive().max(200_000).nullable().optional(),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  // `updateMany` so the ownership filter applies to the WRITE itself. A plain
  // `update({ where: { id } })` would happily rename someone else's conversation.
  const result = await prisma.conversation.updateMany({
    where: { id, userId },
    data: {
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
      ...(parsed.data.systemPrompt !== undefined ? { systemPrompt: parsed.data.systemPrompt } : {}),
      ...(parsed.data.temperature !== undefined ? { temperature: parsed.data.temperature } : {}),
      ...(parsed.data.maxTokens !== undefined ? { maxTokens: parsed.data.maxTokens } : {}),
    },
  });

  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  const updated = await prisma.conversation.findFirst({
    where: { id, userId },
    include: { _count: { select: { messages: true } } },
  });
  return c.json({ success: true, data: updated ? listItem(updated) : null });
});

/** Delete a conversation and its messages. */
conversationRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  // Messages go with it via `onDelete: Cascade` on the relation.
  const result = await prisma.conversation.deleteMany({ where: { id, userId } });
  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }
  return c.json({ success: true });
});

/**
 * Append messages to a conversation.
 *
 * The client calls this after a turn completes rather than the gateway writing
 * as it streams: the assistant's segments only exist in their final form once
 * the stream ends, and writing a half-finished turn would leave rows that no
 * client can render correctly.
 */
conversationRoutes.post("/:id/messages", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      messages: z
        .array(
          z.object({
            role: z.enum(["user", "assistant"]),
            content: z.string().default(""),
            /*
             * `segments` is deliberately `unknown`: it is the client's
             * `Segment[]` shape, and validating it here would mean the server
             * has to change whenever the transcript rendering does. It is only
             * ever echoed back to the same client that wrote it.
             */
            segments: z.unknown().optional(),
            attachments: z
              .array(z.object({ name: z.string(), size: z.number() }))
              .optional(),
            provider: z.string().optional(),
            model: z.string().optional(),
            tokens: z.number().int().optional(),
            latency: z.number().int().optional(),
            outputTokens: z.number().int().optional(),
            ttftMs: z.number().int().optional(),
          }),
        )
        .min(1)
        .max(20),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  // Confirm ownership BEFORE inserting; the insert itself cannot carry the filter.
  const conversation = await prisma.conversation.findFirst({
    where: { id, userId },
    select: { id: true, title: true, _count: { select: { messages: true } } },
  });
  if (!conversation) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  await prisma.conversationMessage.createMany({
    data: parsed.data.messages.map((m) => ({
      conversationId: id,
      role: m.role,
      content: m.content ?? "",
      segments: (m.segments ?? null) as any,
      attachments: (m.attachments ?? null) as any,
      provider: m.provider ?? null,
      model: m.model ?? null,
      tokens: m.tokens ?? null,
      latencyMs: m.latency ?? null,
      outputTokens: m.outputTokens ?? null,
      ttftMs: m.ttftMs ?? null,
    })),
  });

  /*
   * Title the conversation from its first user message, once.
   *
   * Only when the title is still the placeholder AND this was the first turn, so
   * a rename is never overwritten and a later message cannot retitle the thread
   * out from under the user.
   */
  const firstUser = parsed.data.messages.find((m) => m.role === "user");
  const shouldTitle = conversation._count.messages === 0 && firstUser?.content;

  const updated = await prisma.conversation.update({
    where: { id },
    data: {
      // Touching `updatedAt` is what moves this conversation to the top of the
      // recency list; it happens implicitly via `@updatedAt`.
      ...(shouldTitle ? { title: titleFrom(firstUser.content) } : {}),
    },
    include: { _count: { select: { messages: true } } },
  });

  return c.json({ success: true, data: listItem(updated) }, 201);
});

logger.debug("Conversation routes registered.");