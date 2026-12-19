/**
 * The conversation row's two controls, asserted where they live.
 *
 * Both bugs they cover are invisible to every other kind of test, because both are CSS layer
 * problems rather than logic:
 *
 *  1. The hover cluster held pin, share and download, so the title stepped aside by 80px for
 *     two actions that were already menu items - and being `opacity-0` but not
 *     `pointer-events-none`, the invisible cluster swallowed clicks on the left of every row.
 *  2. The menu button could not be clicked. The title is `transform`ed on hover, which creates a
 *     stacking context - painted in the positioned layer - while the trigger stayed static, so
 *     the slid title covered it. The row highlighted and the button never received the event,
 *     which reads as "the hamburger does not work".
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");

describe("the hover cluster", () => {
  const cluster = source.slice(
    source.indexOf("The hover control: the PIN, and nothing else."),
    source.indexOf("onClick={onSelect}"),
  );

  test("holds the pin and nothing else", () => {
    expect(cluster).toContain("onTogglePin");
    // Share and Download are menu items; a second home for them is what widened the cluster.
    expect(cluster).not.toContain("onShare");
    expect(cluster).not.toContain("onDownload");
  });

  test("cannot swallow clicks while invisible", () => {
    // `opacity-0` stays hit-testable, which is why the class pair matters.
    expect(cluster).toContain("pointer-events-none");
    expect(cluster).toContain("group-hover/row:pointer-events-auto");
  });
});

describe("stepping aside", () => {
  test("the title shifts by one button, not three", () => {
    expect(source).toContain("group-hover/row:translate-x-7");
    expect(source).not.toContain("translate-x-[5rem]");
  });
});

describe("the menu button", () => {
  test("paints above the transformed title", () => {
    const trigger = source.slice(source.indexOf("relative z-10 opacity-0"), source.indexOf("relative z-10 opacity-0") + 120);
    expect(trigger).toContain("relative z-10");
    expect(trigger).toContain("group-hover/row:opacity-100");
  });

  test("is labelled, since the glyph carries no text", () => {
    expect(source).toContain('aria-label="Conversation options"');
  });
});

