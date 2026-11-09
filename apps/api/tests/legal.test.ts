import { describe, expect, test } from "bun:test";
import {
  FOOTER_PRIVACY_TOKEN,
  FOOTER_TERMS_TOKEN,
  LIMITS,
  appendFooterToken,
  footerToken,
  footerTokens,
  parseSections,
  removeFooterToken,
  validateDocument,
  validateDocumentId,
  validateFooter,
  validateUrl,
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

describe("validateDocumentId", () => {
  test("lowercases and accepts a plain key", () => {
    const result = validateDocumentId("Cookies");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe("cookies");
  });

  test("rejects an empty key", () => {
    expect(validateDocumentId("  ").ok).toBe(false);
  });

  /*
   * The key is interpolated into a footer marker and a URL segment, so anything that would
   * make the marker ambiguous - a brace, a space, a slash - has to be refused here rather
   * than escaped in three places later.
   */
  test("rejects a key that would break the marker syntax", () => {
    for (const key of ["a b", "a{b", "a/b", "a.b", "-leading"]) {
      expect(validateDocumentId(key).ok).toBe(false);
    }
  });

  test("rejects a key over the length bound", () => {
    expect(validateDocumentId("x".repeat(LIMITS.id + 1)).ok).toBe(false);
  });
});

describe("validateUrl", () => {
  test("accepts https and a site-relative path", () => {
    expect(validateUrl("https://example.com/terms").ok).toBe(true);
    expect(validateUrl("/legal/terms").ok).toBe(true);
  });

  test("an empty value means no link, and is not an error", () => {
    const result = validateUrl("   ");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe("");
  });

  /*
   * These end up in an `href` and an `img src` on an unauthenticated page, so the scheme
   * allow-list is the security boundary rather than a formatting preference.
   */
  test("rejects javascript and data schemes", () => {
    expect(validateUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateUrl("data:image/svg+xml;base64,AAAA").ok).toBe(false);
  });

  test("rejects a bare host with no scheme, which would resolve relative to the dashboard", () => {
    expect(validateUrl("example.com/terms").ok).toBe(false);
  });

  test("rejects a value containing whitespace", () => {
    expect(validateUrl("https://example.com/a b").ok).toBe(false);
  });
});

describe("validateDocument", () => {
  const base = { title: "Terms", body: "## One\n\nText." };

  test("a well-formed document returns the normalised text and its sections", () => {
    const result = validateDocument({ ...base, body: "## One\r\n\r\nText.\r\n" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value = result.value;
      expect(value.title).toBe("Terms");
      expect(value.body).toBe("## One\n\nText.");
      expect(value.sections).toHaveLength(1);
      expect(value.link).toBe("");
      expect(value.logo).toBe("");
    }
  });

  test("a missing title is reported against the title", () => {
    const result = validateDocument({ ...base, title: "   " });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.title).toContain("Give the document a title");
  });

  /*
   * The body became optional when documents gained a link and a logo: a document that is
   * only an external page, and one that is only a mark, are both legitimate. What is not
   * legitimate is a document with nothing in it at all, and the error has to say so rather
   * than complain about a missing heading.
   */
  test("a document with no text, no link and no logo is rejected", () => {
    const result = validateDocument({ ...base, body: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain("Add the text, a link, or a logo");
  });

  test("a link-only document is accepted, with no sections", () => {
    const result = validateDocument({ title: "Cookies", body: "", link: "https://example.com/cookies" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.sections).toEqual([]);
      expect(result.value.link).toBe("https://example.com/cookies");
    }
  });

  test("a logo-only document is accepted", () => {
    const result = validateDocument({ title: "Badge", body: "", logo: "https://example.com/logo.svg" });
    expect(result.ok).toBe(true);
  });

  test("a body that does not start with a heading is rejected with an example", () => {
    const result = validateDocument({ ...base, body: "Just a paragraph." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain("Start with a section heading");
  });

  test("a heading with no text under it is named in the error", () => {
    const result = validateDocument({ ...base, body: "## Empty\n\n## Filled\n\nText." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.body).toContain('The section "Empty" has no text');
  });

  test("a title over the limit is rejected, not truncated", () => {
    const result = validateDocument({ ...base, title: "x".repeat(LIMITS.title + 1) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.title).toContain(String(LIMITS.title));
  });

  test("a body over the limit is rejected", () => {
    const result = validateDocument({ ...base, body: `## One\n\n${"x".repeat(LIMITS.body)}` });
    expect(result.ok).toBe(false);
  });

  test("an unsafe link is reported against the link, not silently dropped", () => {
    const result = validateDocument({ ...base, link: "javascript:alert(1)" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.link).toContain("https://");
  });
});

describe("footerTokens", () => {
  test("reports the markers in the order they appear, deduped", () => {
    expect(footerTokens("A {terms} B {privacy} C {terms}")).toEqual(["terms", "privacy"]);
  });

  /*
   * Markers are matched case-insensitively and normalised to the key's own casing, because an
   * operator typing `{Terms}` in a sentence means the terms document and there is no second
   * document whose key differs only in case.
   */
  test("normalises the case of a marker and ignores text that only looks like one", () => {
    expect(footerTokens("Use {TERMS} or {a b} or {")).toEqual(["terms"]);
  });
});

describe("validateFooter", () => {
  const ids = ["terms", "privacy"];

  test("accepts a sentence containing a marker for every document", () => {
    const result = validateFooter({ text: `Agree to our ${FOOTER_TERMS_TOKEN} and ${FOOTER_PRIVACY_TOKEN}.` }, ids);
    expect(result.ok).toBe(true);
  });

  test("accepts the markers in either order and with other words around them", () => {
    const result = validateFooter({ text: `${FOOTER_PRIVACY_TOKEN} first, ${FOOTER_TERMS_TOKEN} second.` }, ids);
    expect(result.ok).toBe(true);
  });

  /*
   * The point of requiring every document: a footer that never names one leaves it with no
   * way to be opened from the login page, so the operator would have written a policy nobody
   * can read. The rule generalised from two documents to N, which is why it is computed from
   * the list rather than spelled as two constants.
   */
  test("rejects a footer missing a document, naming its marker", () => {
    const result = validateFooter({ text: `Agree to our ${FOOTER_PRIVACY_TOKEN}.` }, ids);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.text).toContain(FOOTER_TERMS_TOKEN);
  });

  test("rejects a marker naming a document that does not exist", () => {
    const result = validateFooter({ text: `${FOOTER_TERMS_TOKEN} ${FOOTER_PRIVACY_TOKEN} ${footerToken("cookies")}` }, ids);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.text).toContain('"cookies"');
  });

  test("accepts a third document once it exists", () => {
    const result = validateFooter(
      { text: `${FOOTER_TERMS_TOKEN} ${FOOTER_PRIVACY_TOKEN} ${footerToken("cookies")}` },
      [...ids, "cookies"],
    );
    expect(result.ok).toBe(true);
  });

  test("rejects an empty footer", () => {
    expect(validateFooter({ text: "  " }, ids).ok).toBe(false);
  });

  test("rejects a footer over the limit", () => {
    const text = `${FOOTER_TERMS_TOKEN}${FOOTER_PRIVACY_TOKEN}${"x".repeat(LIMITS.footer)}`;
    expect(validateFooter({ text }, ids).ok).toBe(false);
  });
});

describe("appendFooterToken", () => {
  test("does nothing when the marker is already there", () => {
    const text = `Agree to our ${FOOTER_TERMS_TOKEN}.`;
    expect(appendFooterToken(text, "terms")).toBe(text);
  });

  /*
   * Adding a document appends its marker, and the sentence has to stay a sentence: the
   * marker goes before the closing full stop rather than after it.
   */
  test("inserts before the closing punctuation", () => {
    expect(appendFooterToken(`Agree to our ${FOOTER_TERMS_TOKEN}.`, "cookies")).toBe(
      `Agree to our ${FOOTER_TERMS_TOKEN}, ${footerToken("cookies")}.`,
    );
  });

  test("appends to a sentence with no closing punctuation", () => {
    expect(appendFooterToken("Agree to our terms", "cookies")).toBe(`Agree to our terms ${footerToken("cookies")}`);
  });

  test("an empty footer becomes the marker alone", () => {
    expect(appendFooterToken("", "cookies")).toBe(footerToken("cookies"));
  });
});

describe("removeFooterToken", () => {
  /*
   * Deleting a document strips its marker, and the sentence must not be left with a double
   * space, a dangling comma or an "and" pointing at nothing - all three were visible in the
   * login footer when this was a plain replace.
   */
  test("removes the marker and the conjunction that joined it, so the sentence still reads", () => {
    expect(removeFooterToken(`Agree to our ${FOOTER_TERMS_TOKEN} and ${FOOTER_PRIVACY_TOKEN}.`, "terms")).toBe(
      `Agree to our ${FOOTER_PRIVACY_TOKEN}.`,
    );
  });

  test("removes a trailing marker without leaving a dangling comma", () => {
    expect(
      removeFooterToken(`${FOOTER_TERMS_TOKEN}, ${FOOTER_PRIVACY_TOKEN}, ${footerToken("cookies")}.`, "cookies"),
    ).toBe(`${FOOTER_TERMS_TOKEN}, ${FOOTER_PRIVACY_TOKEN}.`);
  });

  test("removes a middle marker without leaving a double space", () => {
    const text = `${FOOTER_TERMS_TOKEN} ${footerToken("cookies")} ${FOOTER_PRIVACY_TOKEN}`;
    expect(removeFooterToken(text, "cookies")).toBe(`${FOOTER_TERMS_TOKEN} ${FOOTER_PRIVACY_TOKEN}`);
  });

  test("leaves a sentence that does not mention the document alone", () => {
    const text = `${FOOTER_TERMS_TOKEN} ${FOOTER_PRIVACY_TOKEN}`;
    expect(removeFooterToken(text, "cookies")).toBe(text);
  });
});
