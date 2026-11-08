import { describe, expect, test } from "bun:test";
import { footerLabel, footerParts } from "../src/lib/legal-text.js";

/*
 * The login footer is an editable sentence whose two document names have to stay links. The
 * split is what lets an operator move them, so each case below is a shape the stored text can
 * take and a naive `replace` would get wrong.
 */

describe("footerParts", () => {
  test("splits the default sentence into text, terms, text, privacy, text", () => {
    const parts = footerParts("By clicking continue, you agree to our {terms} and {privacy}.");
    expect(parts).toEqual([
      { kind: "text", text: "By clicking continue, you agree to our " },
      { kind: "terms" },
      { kind: "text", text: " and " },
      { kind: "privacy" },
      { kind: "text", text: "." },
    ]);
  });

  test("keeps the operator's own order, because the sentence is theirs", () => {
    const parts = footerParts("{privacy} then {terms}");
    expect(parts.map((part) => part.kind)).toEqual(["privacy", "text", "terms"]);
  });

  test("a sentence with no markers is one text part rather than nothing", () => {
    expect(footerParts("No links here.")).toEqual([{ kind: "text", text: "No links here." }]);
  });

  test("each marker is recognised every time it appears", () => {
    const parts = footerParts("{terms} / {terms} / {privacy}");
    expect(parts.filter((part) => part.kind === "terms")).toHaveLength(2);
    expect(parts.filter((part) => part.kind === "privacy")).toHaveLength(1);
  });

  test("empty text produces no parts", () => {
    expect(footerParts("")).toEqual([]);
  });
});

describe("footerLabel", () => {
  test("uses the document's own title, so renaming it renames the link", () => {
    expect(footerLabel("terms", { terms: "Service Agreement", privacy: "Privacy Policy" })).toBe(
      "Service Agreement",
    );
  });

  /*
   * The footer renders before the content request lands, or without it when that request
   * fails. A blank label would be a button only a screen reader could announce, and a missing
   * button would delete part of the operator's sentence.
   */
  test("falls back to a readable name when the titles are not loaded", () => {
    expect(footerLabel("terms")).toBe("Terms of Service");
    expect(footerLabel("privacy")).toBe("Privacy Policy");
  });

  test("falls back when the stored title is blank", () => {
    expect(footerLabel("terms", { terms: "  ", privacy: "Privacy" })).toBe("Terms of Service");
  });
});
