/**
 * The conversation list query, and the two views that share it.
 *
 * The sidebar shows active chats and the Archive page shows archived ones with a search
 * box and two filters. They differ by ONE clause, which is exactly why the clause is
 * built here rather than written twice in the route: a fix to "a title match also counts
 * as a message match" has to reach both, and an archived chat must not occupy a slot in
 * a 200-row active list.
 *
 * No database: this asserts the query object, not the rows it would return.
 */
import { describe, expect, test } from "bun:test";
import { conversationQuery } from "../src/services/conversation-query.js";

describe("the archived clause", () => {
  test("the sidebar excludes archived chats", () => {
    const { where } = conversationQuery({ userId: "u1" });
    // `null` (not `undefined`) is what Prisma reads as "IS NULL".
    expect(where.archivedAt).toBeNull();
  });

  test("the archive view asks for archived chats only", () => {
    const { where } = conversationQuery({ userId: "u1", archived: true });
    expect(where.archivedAt).toEqual({ not: null });
  });

  test("there is no 'both' - one view or the other", () => {
    for (const archived of [true, false, undefined]) {
      const { where } = conversationQuery({ userId: "u1", archived });
      expect(where.archivedAt === null || typeof where.archivedAt === "object").toBe(true);
    }
  });
});

describe("search", () => {
  test("matches the title OR a message, case-insensitively", () => {
    const { where } = conversationQuery({ userId: "u1", search: "peroxide" });
    expect(where.OR).toEqual([
      { title: { contains: "peroxide", mode: "insensitive" } },
      { messages: { some: { content: { contains: "peroxide", mode: "insensitive" } } } },
    ]);
  });

  test("blank search is no filter at all", () => {
    expect(conversationQuery({ userId: "u1", search: "   " }).where.OR).toBeUndefined();
    expect(conversationQuery({ userId: "u1", search: null }).where.OR).toBeUndefined();
  });
});

describe("the project filter", () => {
  test("a folder id narrows to that folder", () => {
    expect(conversationQuery({ userId: "u1", folder: "f1" }).where.folderId).toBe("f1");
  });

  test("`none` is the unfiled chats, not a folder named none", () => {
    expect(conversationQuery({ userId: "u1", folder: "none" }).where.folderId).toBeNull();
  });

  test("absent means every folder", () => {
    expect("folderId" in conversationQuery({ userId: "u1" }).where).toBe(false);
  });
});

describe("sorting", () => {
  test("every order puts pinned chats first", () => {
    for (const sort of ["updated", "created", "title"] as const) {
      expect(conversationQuery({ userId: "u1", sort }).orderBy[0]).toEqual({ pinned: "desc" });
    }
  });

  test("the three sorts differ where it matters", () => {
    expect(conversationQuery({ userId: "u1" }).orderBy[1]).toEqual({ updatedAt: "desc" });
    expect(conversationQuery({ userId: "u1", sort: "created" }).orderBy[1]).toEqual({ createdAt: "desc" });
    expect(conversationQuery({ userId: "u1", sort: "title" }).orderBy[1]).toEqual({ title: "asc" });
  });

  test("an unknown sort falls back to the sidebar behaviour instead of erroring", () => {
    expect(conversationQuery({ userId: "u1", sort: "nonsense" as never }).orderBy[1]).toEqual({
      updatedAt: "desc",
    });
  });
});
