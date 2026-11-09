import { describe, expect, test } from "bun:test";
import { footerParts, opensExternally } from "../src/lib/legal-text.js";

/*
 * The login footer is an editable sentence whose document names have to stay links. The split
 * is what lets an operator move them, so each case below is a shape the stored text can take
 * and a naive `replace` would get wrong.
 *
 * The markers are document KEYS, not the two fixed words this used to recognise. That is the
 * part that makes the number of documents the operator's decision, so the cases below include
 * a key that did not exist when the pair version shipped.
 */

describe("footerParts", () => {
  test("splits the default sentence into text and document parts", () => {
    const parts = footerParts("By clicking continue, you agree to our {terms} and {privacy}.");
    expect(parts).toEqual([
      { kind: "text", text: "By clicking continue, you agree to our " },
      { kind: "document", id: "terms" },
      { kind: "text", text: " and " },
      { kind: "document", id: "privacy" },
      { kind: "text", text: "." },
    ]);
  });

  test("keeps the operator's own order, because the sentence is theirs", () => {
    const parts = footerParts("{privacy} then {terms}");
    expect(parts).toEqual([
      { kind: "document", id: "privacy" },
      { kind: "text", text: " then " },
      { kind: "document", id: "terms" },
    ]);
  });

  /*
   * The whole point of the key being the marker: a document the operator added is linked by
   * writing its own key, with no code change and no new token syntax.
   */
  test("recognises a key the build has never heard of", () => {
    expect(footerParts("Read the {cookies} policy.")).toEqual([
      { kind: "text", text: "Read the " },
      { kind: "document", id: "cookies" },
      { kind: "text", text: " policy." },
    ]);
  });

  test("a sentence with no markers is one text part rather than nothing", () => {
    expect(footerParts("No links here.")).toEqual([{ kind: "text", text: "No links here." }]);
  });

  test("each marker is recognised every time it appears", () => {
    const parts = footerParts("{terms} / {terms} / {privacy}");
    expect(parts.filter((part) => part.kind === "document" && part.id === "terms")).toHaveLength(2);
    expect(parts.filter((part) => part.kind === "document" && part.id === "privacy")).toHaveLength(1);
  });

  test("empty text produces no parts", () => {
    expect(footerParts("")).toEqual([]);
  });

  /* A stray brace or a space is text, not a marker, so the sentence is not mangled around it. */
  test("text that only looks like a marker stays text", () => {
    expect(footerParts("Use {a b} or {")).toEqual([{ kind: "text", text: "Use {a b} or {" }]);
  });
});

describe("opensExternally", () => {
  /*
   * A document that is only a URL has no text to put in a dialog, so its marker becomes an
   * anchor. Opening a dialog for it would present an empty box with a button in it.
   */
  test("a document with a link and no sections opens its URL directly", () => {
    expect(opensExternally({ id: "cookies", title: "Cookies", link: "https://example.com/c", sections: [] })).toBe(true);
  });

  test("a document with a link AND text keeps the dialog", () => {
    expect(
      opensExternally({
        id: "terms",
        title: "Terms",
        link: "https://example.com/t",
        sections: [{ heading: "One", paragraphs: ["Text."] }],
      }),
    ).toBe(false);
  });

  test("a document with no link opens the dialog", () => {
    expect(opensExternally({ id: "terms", title: "Terms", link: null, sections: [] })).toBe(false);
  });

  test("an unknown document is not treated as external", () => {
    expect(opensExternally(undefined)).toBe(false);
  });
});
