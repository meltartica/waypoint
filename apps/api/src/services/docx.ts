/**
 * A `.docx` writer, and the zip it has to live in.
 *
 * Word documents are not a format so much as a folder of XML in a zip, and the smallest honest version
 * of that is three files: `[Content_Types].xml` naming the part, `_rels/.rels` pointing at it, and
 * `word/document.xml` holding the paragraphs. That is what this writes - no `styles.xml`, because the
 * only styles a chat answer needs (bold, italic, monospace, a heading that is bigger than the body) can
 * be set directly on the run, and a stylesheet with four entries is a second representation of the same
 * decision.
 *
 * The zip entries are STORED, not deflated: valid, byte-identical on every platform, and one less
 * thing between the text and Word. A document export is a few kilobytes; the compression it gives up
 * buys nothing.
 *
 * Deliberately absent: images, tables, page headers and a table of contents. Each is a rendering
 * project, and a half-rendered table in a legal letter is worse than a paragraph.
 */
import type { Block, Span } from "./markdown-blocks.js";

/* ─── ZIP (store only) ─────────────────────────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/**
 * A minimal ZIP archive, store-only.
 *
 * Local header + data for each entry, then the central directory, then the end-of-directory record -
 * the three structures a reader needs, written by hand rather than by a dependency that exists only to
 * wrap `deflateRaw`.
 */
export function zipStore(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // method 0 = stored
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const dir = new Uint8Array(46 + name.length);
    const dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true); // central directory entry
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint16(8, 0, true);
    dv.setUint16(10, 0, true);
    dv.setUint16(12, 0, true);
    dv.setUint16(14, 0, true);
    dv.setUint32(16, crc, true);
    dv.setUint32(20, size, true);
    dv.setUint32(24, size, true);
    dv.setUint16(28, name.length, true);
    dv.setUint16(30, 0, true);
    dv.setUint16(32, 0, true);
    dv.setUint16(34, 0, true);
    dv.setUint16(36, 0, true);
    dv.setUint32(38, 0, true);
    dv.setUint32(42, offset, true);
    dir.set(name, 46);

    chunks.push(local, entry.data);
    central.push(dir);
    offset += local.length + size;
  }

  const centralSize = central.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const all = [...chunks, ...central, end];
  const total = all.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/* ─── OOXML ────────────────────────────────────────────────────────── */

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // The characters XML 1.0 forbids outright, which a model occasionally emits.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
}

/** Half-points: 11pt body, and a heading scale that reads as a hierarchy in Word's default font. */
const HEADING_SIZES: Record<number, number> = { 1: 36, 2: 30, 3: 26, 4: 24, 5: 22, 6: 22 };

function runs(spans: Span[], size = 22): string {
  return spans
    .map((span) => {
      const props = [
        span.bold ? "<w:b/>" : "",
        span.italic ? "<w:i/>" : "",
        span.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : "",
        size !== 22 ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : "",
      ].join("")
      // `xml:space="preserve"` keeps a run's leading or trailing space, which a model writes often
      // around bold text and which Word would otherwise trim.
      return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${escapeXml(span.text)}</w:t></w:r>`
    })
    .join("")
}

function paragraph(inner: string, options: { style?: string; indent?: number; mono?: boolean } = {}): string {
  const props = [
    options.style ? `<w:pStyle w:val="${options.style}"/>` : "",
    options.indent ? `<w:ind w:left="${options.indent}"/>` : "",
    // Keep a quoted or code block visually distinct without a stylesheet.
    options.mono ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : "",
  ].join("")
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${inner || "<w:r><w:t/></w:r>"}</w:p>`
}

/** The document body: one Word paragraph per Markdown block. */
function documentXml(blocks: Block[]): string {
  const body = blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
          return paragraph(runs(block.spans, HEADING_SIZES[block.level] ?? 22).replace(/<w:rPr>/g, "<w:rPr><w:b/>"))
        case "paragraph":
          return paragraph(runs(block.spans))
        case "quote":
          return paragraph(runs(block.spans).replace(/<w:rPr>/g, "<w:rPr><w:i/>"), { indent: 720 })
        case "code":
          // One paragraph per line, each monospaced: Word has no notion of a preformatted block.
          return block.text
            .split("\n")
            .map((line) => paragraph(runs([{ text: line }], 20).replace(/<w:rPr>/g, '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>'), { indent: 360 }))
            .join("")
        case "list":
          return block.items
            .map((item, at) => paragraph(runs([{ text: block.ordered ? `${at + 1}. ` : "• " }, ...item]), { indent: 360 }))
            .join("")
      }
    })
    .join("")

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`

/** The `.docx` bytes for a parsed document. */
export function toDocx(blocks: Block[]): Uint8Array {
  const encoder = new TextEncoder()
  return zipStore([
    { name: "[Content_Types].xml", data: encoder.encode(CONTENT_TYPES) },
    { name: "_rels/.rels", data: encoder.encode(ROOT_RELS) },
    { name: "word/document.xml", data: encoder.encode(documentXml(blocks)) },
  ])
}
