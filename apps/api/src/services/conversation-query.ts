/**
 * The WHERE and ORDER BY for the conversation list, in one place.
 *
 * Two views read this list - the sidebar (active chats) and the Archive page (archived
 * ones with a search box and two filters) - and the only difference between them is the
 * `archivedAt` clause. Building the query from parameters here rather than inline in the
 * route means the two cannot drift into disagreeing about, say, whether a title match
 * also counts as a message match.
 *
 * Pure on purpose: no Prisma client, no request, so the rules are testable without a
 * database.
 */

/** `updated` is the sidebar's default; `title` is the Archive page's A-Z option. */
export type ConversationSort = "updated" | "created" | "title";

export interface ConversationQueryInput {
  userId: string;
  /** Free text; matches the title OR any message. Trimmed by the caller. */
  search?: string | null;
  /** `true` = archived only, anything else = active only. There is no "both". */
  archived?: boolean;
  /**
   * `undefined` = any folder, `"none"` = unfiled only, anything else = that folder id.
   *
   * A sentinel rather than a nullable string because the query string cannot carry
   * `null`, and "the unfiled chats" is a filter people actually use.
   */
  folder?: string | null;
  sort?: ConversationSort;
}

/** What Prisma receives. Loose types: this module must not import the client. */
export interface ConversationQuery {
  where: Record<string, unknown>;
  orderBy: Record<string, "asc" | "desc">[];
}

export function conversationQuery(input: ConversationQueryInput): ConversationQuery {
  const search = input.search?.trim() ?? "";
  const where: Record<string, unknown> = {
    userId: input.userId,
    /*
     * Archiving is a filter, not a flag the client applies afterwards: the list is
     * capped at 200 rows, so an archived chat that came back in the response and was
     * hidden in the browser would still be taking a slot from an active one.
     */
    archivedAt: input.archived ? { not: null } : null,
  };

  if (search) {
    where.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { messages: { some: { content: { contains: search, mode: "insensitive" } } } },
    ];
  }

  if (input.folder !== undefined && input.folder !== null) {
    where.folderId = input.folder === "none" ? null : input.folder;
  }

  /*
   * Pinned first everywhere: a pin is a statement about where a chat belongs, and it
   * survives archiving - restoring a chat should put it back where it was.
   */
  const orderBy: Record<string, "asc" | "desc">[] =
    input.sort === "title"
      ? [{ pinned: "desc" }, { title: "asc" }]
      : input.sort === "created"
        ? [{ pinned: "desc" }, { createdAt: "desc" }]
        : [{ pinned: "desc" }, { updatedAt: "desc" }];

  return { where, orderBy };
}
