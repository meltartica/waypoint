/**
 * One conversation, as a file.
 *
 * The chat is stored as segments (text, reasoning, tool calls, attachments) and the client
 * renders them; this is the same transcript in a shape another tool can read - Markdown for
 * a person, JSON for a script. It exists because "share this conversation" has no public
 * URL to point at (a gateway is not a public chat service), so the honest version of sharing
 * is handing over the content.
 *
 * Its own router, mounted at `/conversations` BEFORE the conversation router, for the same
 * reason `conversation-runs.ts` is: `/:id/export` must not be read as a conversation id.
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";

export const conversationExportRoutes = new Hono();

conversationExportRoutes.use("*", authMiddleware);

/** A filename that survives every filesystem, from a title a person typed. */
function filenameFor(title: string, extension: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "conversation"}.${extension}`;
}

/** The visible text of one assistant turn, out of its segments. */
function turnText(segments: unknown, fallback: string): string {
  if (!Array.isArray(segments)) return fallback;
  const parts: string[] = [];
  for (const value of segments) {
    const segment = value as Record<string, unknown>;
    if (segment?.kind === "text" && typeof segment.text === "string") parts.push(segment.text);
    else if (segment?.kind === "thought" && typeof segment.text === "string") {
      // Reasoning is part of the record, marked as such: a transcript that silently dropped
      // the scratchpad would read as a model that answered instantly.
      parts.push(`> _Thinking_\n>\n> ${segment.text.replace(/\n/g, "\n> ")}`);
    } else if (segment?.kind === "tool") {
      const name = String(segment.name ?? "tool");
      parts.push(`> **Tool** \`${name}\`${segment.ok === false ? " (failed)" : ""}`);
    }
  }
  return parts.join("\n\n") || fallback;
}

conversationExportRoutes.get("/:id/export", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id") as string;
  const format = c.req.query("format") === "json" ? "json" : "md";

  const conversation = await prisma.conversation.findFirst({
    where: { id, userId },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!conversation) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  const filename = filenameFor(conversation.title, format);

  if (format === "json") {
    return new Response(
      JSON.stringify(
        {
          id: conversation.id,
          title: conversation.title,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          messages: conversation.messages.map((m) => ({
            role: m.role,
            content: m.content,
            segments: m.segments ?? null,
            attachments: m.attachments ?? null,
            provider: m.provider,
            model: m.model,
            createdAt: m.createdAt,
          })),
        },
        null,
        2,
      ),
      {
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const body = [
    `# ${conversation.title}`,
    "",
    `_Exported from Waypoint, ${new Date().toISOString().slice(0, 10)}._`,
    "",
    ...conversation.messages.flatMap((m) => [
      `## ${m.role === "user" ? "You" : m.model || m.provider || "Assistant"}`,
      "",
      m.role === "user" ? m.content : turnText(m.segments, m.content),
      "",
    ]),
  ].join("\n");

  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
});
