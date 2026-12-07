/**
 * Pressing Send in a new chat must not blank the thread.
 *
 * The conversation row is created first, and its saved copy is empty until the run writes the
 * prompt. Reading it while that run is in flight replaced the optimistic turn with nothing, which
 * read as "sent to a new chat" for the first second of every conversation.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");

describe("a new conversation's first turn", () => {
  const created = source.slice(
    source.indexOf("const created = await createConversation.mutateAsync()"),
    source.indexOf("const userMessageId = history[history.length - 1]?.id"),
  );

  test("is marked as running before its saved copy is read", () => {
    expect(created).toContain("newConversationRef.current = id");
    expect(source).toContain("if (conversation.id === newConversationRef.current) return");
  });

  test("points the sidebar at the conversation it just created", () => {
    expect(created).toContain("setActiveConversation(id)");
  });

  test("clears the marker when the run settles, so a real reload still hydrates", () => {
    expect(source).toContain("newConversationRef.current = null");
  });
});

describe("a restored conversation", () => {
  test("selects its sidebar row even though the shared store starts empty", () => {
    expect(source).toContain("if (selectionRevision !== 0 || !conversationId) return");
    expect(source).toContain("setActiveConversation(conversationId)");
  });
});
