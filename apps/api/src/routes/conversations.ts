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
import { decryptSafe } from "../services/personal-crypto.js";
import { logger } from "@waypoint/utils";

export const conversationRoutes = new Hono();

conversationRoutes.use("*", authMiddleware);

/**
 * Questions that cannot title anything on their own.
 *
 * "hi" and "why?" are the whole message, so a title made from them says nothing
 * about the thread. They are the cases where the model's own first line is the
 * only text in the conversation that identifies it.
 */
const BARE_QUESTION = /^(hi|hey|hello|yo|sup|thanks|thank you|ok|okay|cool|help|test|why|what|how|who|when|where|\?+)[!.?\s]*$/i;

/**
 * Reduce a reply to the one line that can serve as a title.
 *
 * Markdown is stripped rather than escaped: a title reading "**Here** is the
 * `answer`" is worse than the same words without the dressing, and the sidebar
 * has no renderer for it. The gateway's own `[1]` citation chips go too, because
 * a link number in a title is noise.
 */
function headline(text: string): string {
  const flat = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\d+\]/g, " ")
    .replace(/^[#>\-*+\d.\s]+/gm, " ")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!flat) return "";

  /* The first sentence, when it ends early enough to be a title. Otherwise the
   * whole first block, which the length cut below trims properly. */
  const stop = flat.search(/[.!?](\s|$)/);
  if (stop > 0 && stop <= 60) return flat.slice(0, stop);
  return flat;
}

/**
 * Derive a title from the first turn: what the person asked, and what came back.
 *
 * The question is preferred, because it is the words the person will recognise in
 * the sidebar. The reply is used only when the question cannot stand as a title —
 * under three words, under a dozen characters, or a bare greeting — in which case
 * the opening of the answer is the only text that names the topic.
 *
 * Trimmed at a word boundary rather than mid-word: a title ending "explain how
 * the gatewa" reads like a bug. Newlines collapse first, because a pasted
 * multi-line message would otherwise put a line break in the sidebar.
 */
function titleFrom(userText: string, answerText?: string): string {
  const asked = String(userText ?? "").replace(/\s+/g, " ").trim();
  const words = asked.split(" ").filter(Boolean);
  const thin = words.length < 3 || asked.length < 12 || BARE_QUESTION.test(asked);

  const flat = (thin ? headline(answerText ?? "") || asked : asked).trim();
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
  folderId: string | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { messages: number };
}) {
  return {
    id: row.id,
    title: row.title,
    pinned: row.pinned,
    folderId: row.folderId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount: row._count?.messages ?? 0,
  };
}

/** Shape a folder row, with the count the sidebar shows beside its name. */
function folderItem(row: {
  id: string;
  name: string;
  position: number;
  _count?: { conversations: number };
}) {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    count: row._count?.conversations ?? 0,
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

// ─── Folders ──────────────────────────────────────────────────────
//
// Registered BEFORE `/:id`, for exactly the reason the prompts above are: Hono
// dispatches to the first matching pattern, so `GET /conversations/folders`
// declared after `GET /:id` would be read as one conversation whose id is
// "folders" — a 404 that looks like a missing row rather than a routing mistake.

/** This user's folders, in the order they chose, each with its chat count. */
conversationRoutes.get("/folders", async (c) => {
  const userId = c.get("userId") as string;

  const rows = await prisma.conversationFolder.findMany({
    where: { userId },
    // `position` is the user's order; `name` only breaks a tie so the list is
    // stable rather than whatever the database happens to return.
    orderBy: [{ position: "asc" }, { name: "asc" }],
    include: { _count: { select: { conversations: true } } },
  });

  return c.json({ success: true, data: rows.map(folderItem) });
});

/** Create a folder. Appended to the end of the user's order. */
conversationRoutes.post("/folders", async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json().catch(() => ({}));

  const parsed = z.object({ name: z.string().trim().min(1).max(60) }).safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  /*
   * A duplicate name is a 409, not a silent suffix.
   *
   * Two folders called "work" cannot be told apart in the sidebar and cannot be
   * chosen between when filing a chat, so the ambiguity is refused at the point
   * the user can still fix it. `@@unique([userId, name])` is the real guard; this
   * check only turns the database error into a useful message.
   */
  const existing = await prisma.conversationFolder.findFirst({
    where: { userId, name: parsed.data.name },
    select: { id: true },
  });
  if (existing) {
    return c.json(
      { success: false, error: { code: "DUPLICATE", message: `A folder called "${parsed.data.name}" already exists.` } },
      409,
    );
  }

  const last = await prisma.conversationFolder.findFirst({
    where: { userId },
    orderBy: { position: "desc" },
    select: { position: true },
  });

  const folder = await prisma.conversationFolder.create({
    data: { userId, name: parsed.data.name, position: (last?.position ?? -1) + 1 },
    include: { _count: { select: { conversations: true } } },
  });

  return c.json({ success: true, data: folderItem(folder) }, 201);
});

/** Rename a folder or move it in the order. */
conversationRoutes.patch("/folders/:folderId", async (c) => {
  const userId = c.get("userId") as string;
  const folderId = c.req.param("folderId");
  const body = await c.req.json().catch(() => ({}));

  const parsed = z
    .object({
      name: z.string().trim().min(1).max(60).optional(),
      position: z.number().int().min(0).optional(),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  if (parsed.data.name) {
    const clash = await prisma.conversationFolder.findFirst({
      where: { userId, name: parsed.data.name, NOT: { id: folderId } },
      select: { id: true },
    });
    if (clash) {
      return c.json(
        { success: false, error: { code: "DUPLICATE", message: `A folder called "${parsed.data.name}" already exists.` } },
        409,
      );
    }
  }

  // `updateMany` so the ownership filter applies to the WRITE itself — a plain
  // `update({ where: { id } })` would happily rename someone else's folder.
  const result = await prisma.conversationFolder.updateMany({
    where: { id: folderId, userId },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.position !== undefined ? { position: parsed.data.position } : {}),
    },
  });

  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Folder not found." } }, 404);
  }

  const updated = await prisma.conversationFolder.findFirst({
    where: { id: folderId, userId },
    include: { _count: { select: { conversations: true } } },
  });
  return c.json({ success: true, data: updated ? folderItem(updated) : null });
});

/**
 * Delete a folder.
 *
 * The conversations in it are **not** deleted: `Conversation.folder` is declared
 * `onDelete: SetNull`, so they return to Unfiled. Deleting a folder is a filing
 * decision, and destroying transcripts as a side effect of tidying up the
 * sidebar would be indefensible.
 */
conversationRoutes.delete("/folders/:folderId", async (c) => {
  const userId = c.get("userId") as string;
  const folderId = c.req.param("folderId");

  const result = await prisma.conversationFolder.deleteMany({ where: { id: folderId, userId } });
  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Folder not found." } }, 404);
  }
  return c.json({ success: true });
});

// ─── Conversations ────────────────────────────────────────────────

/**
 * Search across the caller's own data, for the chat search dialog.
 *
 * Three scopes, one row shape, because the dialog renders one row type:
 *
 *   chats     - conversation titles
 *   messages  - conversation message text, with the surrounding snippet
 *   documents - knowledge entries (title and body)
 *
 * Bounded at 20 rows: this feeds a dialog, not an export, and an unbounded
 * `ILIKE` across every message is the one query that would make the dialog slow
 * for a user with years of history. The client caches results per (scope, query)
 * so a repeated search costs no round trip at all.
 *
 * Registered BEFORE `/:id`: Hono dispatches to the first matching pattern, so a
 * `/search` declared after it would be read as one conversation whose id is
 * "search" and answer 404.
 */
conversationRoutes.get("/search", async (c) => {
  const userId = c.get("userId") as string;
  const q = (c.req.query("q") ?? "").trim();
  const scope = (c.req.query("scope") ?? "all") as "all" | "chats" | "messages" | "documents";

  if (q.length === 0) {
    return c.json({ success: true, data: { items: [] } });
  }
  if (q.length > 200) {
    return c.json({ success: false, error: { code: "INVALID_SEARCH", message: "That search is too long." } }, 400);
  }

  const take = 20;

  /*
   * Documents: the body column is AES-256-GCM ciphertext, so `contains` cannot
   * run in SQL. The user's own entries are bounded (a knowledge base, not a
   * corpus), so they are decrypted and matched in memory - the same shape the
   * prompt builder already uses.
   */
  const findDocuments = async () => {
    const entries = await prisma.knowledgeEntry.findMany({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      take: 200,
      select: { id: true, title: true, body: true, updatedAt: true },
    });
    const needle = q.toLowerCase();
    return entries
      .flatMap((row) => {
        const body = decryptSafe(row.body) ?? "";
        const at = body.toLowerCase().indexOf(needle);
        const titleHit = row.title.toLowerCase().includes(needle);
        if (at < 0 && !titleHit) return [];
        return [
          {
            kind: "document" as const,
            id: row.id,
            conversationId: null,
            title: row.title,
            snippet: at < 0 ? null : snippetAround(body, q),
            date: row.updatedAt.toISOString(),
          },
        ];
      })
      .slice(0, take);
  };

  if (scope === "chats") {
    const rows = await prisma.conversation.findMany({
      where: { userId, title: { contains: q, mode: "insensitive" } },
      orderBy: { updatedAt: "desc" },
      take,
      select: { id: true, title: true, updatedAt: true },
    });
    return c.json({
      success: true,
      data: {
        items: rows.map((row) => ({
          kind: "chat" as const,
          id: row.id,
          conversationId: row.id,
          title: row.title,
          snippet: null,
          date: row.updatedAt.toISOString(),
        })),
      },
    });
  }

  if (scope === "messages") {
    const rows = await prisma.conversation.findMany({
      where: { userId, messages: { some: { content: { contains: q, mode: "insensitive" } } } },
      orderBy: { updatedAt: "desc" },
      take,
      select: {
        id: true,
        title: true,
        updatedAt: true,
        messages: {
          where: { content: { contains: q, mode: "insensitive" } },
          // The first match, not the last: a thread that keeps coming back to a
          // word should show where it started, which is what a reader scans for.
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { content: true, role: true, createdAt: true },
        },
      },
    });
    return c.json({
      success: true,
      data: {
        items: rows.map((row) => {
          const hit = row.messages[0];
          return {
            kind: "message" as const,
            id: row.id,
            conversationId: row.id,
            title: row.title,
            snippet: hit ? snippetAround(hit.content, q) : null,
            role: hit?.role ?? null,
            date: (hit?.createdAt ?? row.updatedAt).toISOString(),
          };
        }),
      },
    });
  }

  if (scope === "documents") {
    return c.json({ success: true, data: { items: await findDocuments() } });
  }

  /*
   * `all`: conversations matching by title OR message, plus documents, merged
   * and ordered by date so the newest hit is first regardless of which corpus it
   * came from. Each side is bounded separately before the merge, so one corpus
   * with thousands of matches cannot crowd the other out of the list.
   */
  const conversations = await prisma.conversation.findMany({
    where: {
      userId,
      OR: [
        { title: { contains: q, mode: "insensitive" } },
        { messages: { some: { content: { contains: q, mode: "insensitive" } } } },
      ],
    },
    orderBy: { updatedAt: "desc" },
    take,
    select: {
      id: true,
      title: true,
      updatedAt: true,
      messages: {
        where: { content: { contains: q, mode: "insensitive" } },
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { content: true, role: true, createdAt: true },
      },
    },
  });

  const conversationItems = conversations.map((row) => {
    const hit = row.messages[0];
    return hit
      ? {
          kind: "message" as const,
          id: row.id,
          conversationId: row.id,
          title: row.title,
          snippet: snippetAround(hit.content, q),
          role: hit.role,
          date: hit.createdAt.toISOString(),
        }
      : {
          kind: "chat" as const,
          id: row.id,
          conversationId: row.id,
          title: row.title,
          snippet: null,
          date: row.updatedAt.toISOString(),
        };
  });

  const documents = await findDocuments();
  const merged = [...conversationItems, ...documents]
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, take);

  return c.json({ success: true, data: { items: merged } });
});

/** List this user's conversations, newest first, pinned first. */
conversationRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  /*
   * `?search=` finds a thread by what was SAID in it, not only by its title (T3-6).
   *
   * Server-side rather than filtering the loaded list, because the list is capped at 200
   * recent conversations: the whole point of searching is to reach the old thread that
   * scrolling cannot, and a client-side filter would silently fail at exactly that.
   *
   * A message match returns the matching text as `snippet`, so the result explains WHY it
   * matched. A title match returns no snippet rather than the first message, which would
   * read as a match on the wrong thing.
   */
  const query = (c.req.query("search") ?? "").trim();
  if (query.length > 200) {
    return c.json({ success: false, error: { code: "INVALID_SEARCH", message: "That search is too long." } }, 400);
  }

  const rows = await prisma.conversation.findMany({
    where: query
      ? {
          userId,
          OR: [
            { title: { contains: query, mode: "insensitive" } },
            { messages: { some: { content: { contains: query, mode: "insensitive" } } } },
          ],
        }
      : { userId },
    // Pinned first, then most-recently-used. `updatedAt` moves when a message is
    // appended, so this is "recently active", which is what a history list means.
    orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
    include: {
      _count: { select: { messages: true } },
      // One matching message is enough to build the snippet. `take: 1` keeps the
      // response proportional to the number of hits rather than to the transcript size.
      ...(query
        ? { messages: { where: { content: { contains: query, mode: "insensitive" } }, take: 1, select: { content: true, role: true } } }
        : {}),
    },
    take: 200,
  });

  return c.json({
    success: true,
    data: rows.map((row) => {
      const item = listItem(row);
      if (!query) return item;
      const hit = (row as { messages?: { content: string; role: string }[] }).messages?.[0];
      const titleHit = row.title.toLowerCase().includes(query.toLowerCase());
      return {
        ...item,
        matchedIn: titleHit ? "title" : "message",
        snippet: titleHit || !hit ? null : snippetAround(hit.content, query),
      };
    }),
  });
});

/**
 * A window of text around the match, with the match intact.
 *
 * Trimmed on both sides rather than from the start: a message-length snippet shows the
 * opening of the conversation, which is usually not where the search term was, so the
 * user cannot tell why the row matched.
 */
function snippetAround(content: string, query: string, width = 160): string {
  const at = content.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return content.slice(0, width);
  const start = Math.max(0, at - Math.floor((width - query.length) / 2));
  const end = Math.min(content.length, start + width);
  return `${start > 0 ? "\u2026" : ""}${content.slice(start, end).trim()}${end < content.length ? "\u2026" : ""}`;
}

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
      /*
       * `null` means "unfile it", `undefined` means "leave it where it is" — the
       * same distinction the settings above rely on, and the reason a chat can be
       * taken back OUT of a folder.
       */
      folderId: z.string().nullable().optional(),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  /*
   * The row is read first for two reasons.
   *
   * 1. A folder id from the request body is not trusted to be the caller's.
   *    Without that check, filing a chat would only need a guessed folder id to
   *    attach it to another user's folder: the `updateMany` filter protects the
   *    CONVERSATION but says nothing about the folder it points at.
   * 2. The write below has to preserve `updatedAt`, which means knowing it.
   */
  const existing = await prisma.conversation.findFirst({
    where: { id, userId },
    select: { updatedAt: true },
  });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  if (parsed.data.folderId) {
    const folder = await prisma.conversationFolder.findFirst({
      where: { id: parsed.data.folderId, userId },
      select: { id: true },
    });
    if (!folder) {
      return c.json({ success: false, error: { code: "NOT_FOUND", message: "Folder not found." } }, 404);
    }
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
      ...(parsed.data.folderId !== undefined ? { folderId: parsed.data.folderId } : {}),
      /*
       * Everything above is METADATA, not activity, so `updatedAt` is pinned to
       * the value just read instead of being bumped by `@updatedAt`.
       *
       * The history list groups and sorts by `updatedAt`, so letting a rename, a
       * pin or a filing touch it moved the chat into "Today" and made it look like
       * the conversation had just happened. A folder is a drawer you put a chat
       * in, not something the chat did. Only appending messages is activity, and
       * that path (`POST /:id/messages`) is what moves `updatedAt`.
       */
      updatedAt: existing.updatedAt,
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
   * Title the conversation from its first turn, once.
   *
   * The client sends the question AND the answer together, which is what makes a
   * title from both possible without a second model call or a second request.
   *
   * Only when this was the first turn, so a rename is never overwritten and a
   * later message cannot retitle the thread out from under the user.
   */
  const firstUser = parsed.data.messages.find((m) => m.role === "user");
  const firstAnswer = parsed.data.messages.find((m) => m.role === "assistant");
  const shouldTitle = conversation._count.messages === 0 && firstUser?.content;

  const updated = await prisma.conversation.update({
    where: { id },
    data: {
      // Touching `updatedAt` is what moves this conversation to the top of the
      // recency list; it happens implicitly via `@updatedAt`.
      ...(shouldTitle ? { title: titleFrom(firstUser.content, firstAnswer?.content) } : {}),
    },
    include: { _count: { select: { messages: true } } },
  });

  return c.json({ success: true, data: listItem(updated) }, 201);
});

logger.debug("Conversation routes registered.");