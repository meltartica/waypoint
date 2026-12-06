//! Exports are files other software has to open, so the assertions are about the BYTES: a docx only
//! this code can read is a broken docx, and a zip whose directory is off by four bytes still starts
//! with "PK". Protects: block parsing (headings/lists/quotes/code survive), the paragraph join rule,
//! header-safe filenames, and a `.docx` that mammoth - not our own reader - can parse back.
import { describe, expect, test } from "bun:test";
import mammoth from "mammoth";
import { parseMarkdown, parseInline, slugifyTitle } from "../src/services/markdown-blocks";
import { toDocx, zipStore } from "../src/services/docx";
import { createDocument } from "../src/services/document-tool";

const SAMPLE = `# Authorization letter

I, **Jane Doe**, authorise *my brother* to collect the parcel.

- Passport number: \`A1234567\`
- Reference: 42

1. First
2. Second

> Quoted line

\`\`\`js
const a = 1;
console.log(a);
\`\`\`
`;

describe("markdown blocks", () => {
  test("headings, lists, quotes and code come out as distinct blocks", () => {
    const kinds = parseMarkdown(SAMPLE).map((block) => block.kind);
    expect(kinds).toEqual(["heading", "paragraph", "list", "list", "quote", "code"]);
  });

  test("a paragraph's hard wraps are joined, not kept", () => {
    const [block] = parseMarkdown("one line\nsecond line");
    expect(block).toEqual({ kind: "paragraph", spans: [{ text: "one line second line" }] });
  });

  test("inline emphasis and code survive, links keep their address", () => {
    expect(parseInline("**b** and *i* and `c`")).toEqual([
      { text: "b", bold: true },
      { text: " and " },
      { text: "i", italic: true },
      { text: " and " },
      { text: "c", code: true },
    ]);
    expect(parseInline("[docs](https://example.com/x)")).toEqual([{ text: "docs (https://example.com/x)" }]);
  });

  test("adjacent runs with the same style are merged", () => {
    expect(parseInline("plain then **bold**")).toEqual([{ text: "plain then " }, { text: "bold", bold: true }]);
  });

  test("a filename is safe for a header and a filesystem", () => {
    expect(slugifyTitle('Authorization: "Jane"/Bob\r\nletter')).toBe("Authorization Jane Bob letter");
    expect(slugifyTitle("   ")).toBe("waypoint-answer");
  });
});

describe("docx", () => {
  test("is a zip with the three parts Word needs", () => {
    const bytes = toDocx(parseMarkdown(SAMPLE));
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe("PK");
    const text = new TextDecoder().decode(bytes);
    for (const part of ["[Content_Types].xml", "_rels/.rels", "word/document.xml"]) {
      expect(text).toContain(part);
    }
  });

  test("mammoth reads it back - the round trip is the proof, not our own parser", async () => {
    const bytes = toDocx(parseMarkdown(SAMPLE));
    const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    // What Word would show: the words, on their lines, without markup.
    expect(value).toContain("Authorization letter");
    expect(value).toContain("I, Jane Doe, authorise my brother to collect the parcel.");
    expect(value).toContain("Passport number: A1234567");
    expect(value).toContain("1. First");
    expect(value).toContain("console.log(a);");
    expect(value).not.toContain("**");
    expect(value).not.toContain("```");
  });

  test("XML-special characters are escaped, not injected", () => {
    const text = new TextDecoder().decode(toDocx(parseMarkdown("5 < 6 & 7 > 4 \"quoted\"")));
    expect(text).toContain("5 &lt; 6 &amp; 7 &gt; 4");
    expect(text).not.toContain("<w:t xml:space=\"preserve\">5 < 6");
  });

  test("the archive stores what it says it stores", () => {
    const data = new TextEncoder().encode("hello");
    const zip = zipStore([{ name: "a.txt", data }]);
    // Local header is 30 bytes + name, then the stored bytes verbatim.
    expect(new TextDecoder().decode(zip.subarray(30 + 5, 30 + 5 + 5))).toBe("hello");
  });
});

/*
 * `create_document` is what makes "make me a document" work without an MCP filesystem server, which is
 * what failed in a real turn: the model called `mcp__filesystem__write_file`, the sandbox refused
 * everything outside /app/packages, and the answer was "I wasn't able to store any meaningful result".
 */
describe("create_document", () => {
  test("accepts a document and reports the file it made", () => {
    const made = createDocument({ title: "Authorization letter", format: "docx", content: "# Hello\n\nBody." });
    expect(made.ok).toBe(true);
    expect(made.document).toEqual({ title: "Authorization letter", format: "docx", markdown: "# Hello\n\nBody." });
    expect(JSON.parse(made.content).created).toBe("Authorization letter.docx");
    // The model is told NOT to paste the document again: the card already carries it.
    expect(JSON.parse(made.content).note).toContain("do not paste");
  });

  test("an unknown format falls back to docx rather than failing the turn", () => {
    expect(createDocument({ title: "x", format: "pdf", content: "body" }).document?.format).toBe("docx");
    expect(createDocument({ title: "x", format: "HTML", content: "body" }).document?.format).toBe("html");
  });

  test("missing content is a tool RESULT, not a throw", () => {
    const made = createDocument({ title: "x", format: "docx" });
    expect(made.ok).toBe(false);
    expect(JSON.parse(made.content).error).toContain("content is required");
  });

  test("a document with no title still gets one", () => {
    expect(createDocument({ content: "body" }).document?.title).toBe("Waypoint document");
  });
});
