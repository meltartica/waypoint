/**
 * A produced document belongs to the answer, not to the tool row that made it.
 *
 * The artifact rides the tool segment (that is how a reload rebuilds it), but the card inside the
 * `create_document` row sat above a raw JSON result and read as part of the process. The reply
 * then said "Download the document" with nothing under it. The card is now painted after the
 * text, which is what this guards.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const assistant = source.slice(
  source.indexOf("const AssistantTurn"),
  source.indexOf("function MessageJumpRail"),
);
const toolRow = source.slice(
  source.indexOf("function ToolRow"),
  source.indexOf("/** Pretty-print tool arguments"),
);

describe("a document card", () => {
  test("is collected from the turn's tool segments", () => {
    expect(assistant).toContain('seg.kind === "tool" && seg.document');
  });

  test("is rendered in the answer body, after the text", () => {
    const textBubbles = assistant.indexOf("<TextBubble");
    const card = assistant.indexOf("<DocumentCard");
    expect(textBubbles).toBeGreaterThan(-1);
    expect(card).toBeGreaterThan(textBubbles);
  });

  test("is not left inside the tool row", () => {
    expect(toolRow).not.toContain("<DocumentCard");
  });
});
