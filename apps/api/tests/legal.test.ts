import { describe, expect, test } from "bun:test";
import {
  FOOTER_PRIVACY_TOKEN,
  FOOTER_TERMS_TOKEN,
  LIMITS,
  parseSections,
  validateDocument,
  validateFooter,
} from "../src/services/legal-text.js";

/*
 * The legal documents are operator-editable, so the parser and the validators are the only
 * things standing between a textarea and the login page. Each case below is a way the
 * format can be written that a naive implementation gets wrong.
 */

describe("parseSections", () => {
  test("splits on headings, one section per heading", () => {
    const sections = parseSections("## One\n\nFirst.\n\n## Two\n\nSecond.");
    expect(sections.map((section) => section.heading)).toEqual(["One", "Two"]);
    expect(sections[0]!.paragraphs).toEqual(["First."]);
    expect(sections[1]!.paragraphs).toEqual(["Second."]);
  });

  test("a blank line separates paragraphs, and only a blank line", () => {
    const sections = parseSections("## One\n\nFirst.\n\nSecond.");
    expect(sections[0]!.paragraphs).toEqual(["First.", "Second."]);
  });

  /*
   * The failure this prevents: a policy pasted from a document arrives wrapped at 80
   * columns. If the break were honoured, the paragraph would render with a hard line break
   * in the middle of a sentence on a narrow screen.
   */
  test("hard-wrapped lines join into one paragraph with a space", () => {
    const sections = parseSections("## One\n\nThis sentence was\nwrapped by the editor.");
    expect(sections[0]!.paragraphs).toEqual(["This sentence was wrapped by the editor."]);
  });

  test("CRLF is accepted, because a Windows textarea produces it", () => {
    const sections = parseSections("## One\r\n\r\nFirst.\r\n\r\nSecond.\r\n");
    expect(sections[0]!.heading).toBe("One");
    expect(sections[0]!.paragraphs).toEqual(["First.", "Second."]);
  });

  test("a heading with no text under it keeps an empty paragraph list", () => {
    /* The validator rejects this; the parser must not silently drop the section. */
    const sections = parseSections("## One\n\n## Two\n\nText.");
    expect(sections.map((section) => section.heading)).toEqual(["One", "Two"]);
    expect(sections[0]!.paragraphs).toEqual([]);
  });

  test("text before the first heading is not attributed to a section", () => {
    const sections = parseSections("Loose text.\n\n## One\n\nFirst.");
    expect(sections.map((section) => section.heading)).toEqual(["One"]);
    expect(sections[0]!.paragraphs).toEqual(["First."]);
  });

  test("an empty body parses to no sections rather than one empty one", () => {
    expect(parseSections("")).toEqual([]);
    expect(parseSections("\n\n  \n")).toEqual([]);
  });
});

describe("validateDocument", () => {
  const base = { title: "Terms", body: "## One\n\nText." };

  test("a well-formed document returns the normalised text and its sections", () => {
    const result = validateDocument("terms", { ...base, body: "## One\r\n\r\nText.\r\n" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value = result.value as { title: string; body: string; sections: unknown[] };
      expect(value.title).toBe("Terms");
      expect(value.body).toBe("## One\n\nText.");
      expect(value.sections).toHaveLength(1);
    }
  });

  test("a missing title is reported against the title", () => {
    const result = validateDocument("terms", { ...base, title: "   " });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.title).toContain("Give the document a title");
  });

  test("an empty body points at the template rather than at a length rule", () => {
    const result = validateDocument("terms", { ...base, body: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain("Insert the template");
  });

  test("a body that does not start with a heading is rejected with an example", () => {
    const result = validateDocument("terms", { ...base, body: "Just a paragraph." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain("Start with a section heading");
  });

  test("a heading with no text under it is named in the error", () => {
    const result = validateDocument("terms", { ...base, body: "## Empty\n\n## Filled\n\nText." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain('The section "Empty" has no text');
  });

  test("a title over the limit is rejected, not truncated", () => {
    const result = validateDocument("terms", { ...base, title: "x".repeat(LIMITS.title + 1) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.title).toContain(String(LIMITS.title));
  });

  test("a body over the limit is rejected", () => {
    const result = validateDocument("terms", { ...base, body: `## One\n\n${"x".repeat(LIMITS.body)}` });
    expect(result.ok).toBe(false);
  });
});

describe("validateFooter", () => {
  test("accepts a sentence containing both markers", () => {
    const result = validateFooter({ text: `Agree to our ${FOOTER_TERMS_TOKEN} and ${FOOTER_PRIVACY_TOKEN}.` });
    expect(result.ok).toBe(true);
  });

  test("accepts the two markers in either order and with other words around them", () => {
    const result = validateFooter({
      text: `${FOOTER_PRIVACY_TOKEN} first, ${FOOTER_TERMS_TOKEN} second.`,
    });
    expect(result.ok).toBe(true);
  });

  /*
   * The point of requiring both: a footer naming only one document leaves the other with no
   * way to be opened from the login page, so the operator would have written a policy nobody
   * can read.
   */
  test("rejects a footer missing the terms marker, naming it", () => {
    const result = validateFooter({ text: `Agree to our ${FOOTER_PRIVACY_TOKEN}.` });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.text).toContain(FOOTER_TERMS_TOKEN);
  });

  test("rejects a footer missing the privacy marker, naming it", () => {
    const result = validateFooter({ text: `Agree to our ${FOOTER_TERMS_TOKEN}.` });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.text).toContain(FOOTER_PRIVACY_TOKEN);
  });

  test("rejects an empty footer", () => {
    const result = validateFooter({ text: "  " });
    expect(result.ok).toBe(false);
  });

  test("rejects a footer over the limit", () => {
    const text = `${FOOTER_TERMS_TOKEN}${FOOTER_PRIVACY_TOKEN}${"x".repeat(LIMITS.footer)}`;
    expect(validateFooter({ text }).ok).toBe(false);
  });
});
