/**
 * A reply as a file: Markdown, plain text, HTML or `.docx`.
 *
 * One endpoint, four formats, and no storage: the client posts the answer's own Markdown and gets bytes
 * back. That is deliberate - the export is a rendering of text the caller already has, so writing it
 * to the database first would create a second copy of every answer to keep in step (and there is no
 * upload path, no cleanup job, no orphan).
 *
 * It is also why this works in incognito: nothing here reads or writes a conversation, so a private
 * turn can still produce a document. The bytes ARE the user's; the server keeps none.
 *
 * Authenticated, no permission: the audience is the chat shell, whose seeded role grants nothing. The
 * body is bounded, and the input is only ever text - the formats are rendered from a parsed block list,
 * never from the caller's bytes, so an export cannot smuggle HTML or XML through.
 *
 * PDF is deliberately absent. A text-only PDF needs a font and a layout engine (line breaking, pages,
 * metrics); the honest alternatives are a large dependency or a document that looks broken. `.docx`
 * opens in Word, LibreOffice, Pages and Google Docs, and `html` prints to PDF from any browser.
 */
import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { parseMarkdown, slugifyTitle, type Block, type Span } from "../services/markdown-blocks.js";
import { toDocx } from "../services/docx.js";

export const exportRoutes = new Hono();

exportRoutes.use("*", authMiddleware);

/** 400 KB of Markdown. A long answer is ~20 KB; this is the ceiling, not the expectation. */
const MAX_MARKDOWN = 400_000;

const bodySchema = z
  .object({
    markdown: z.string().min(1).max(MAX_MARKDOWN),
    title: z.string().max(200).optional(),
    format: z.enum(["md", "txt", "html", "docx"]),
  })
  .strict();

const CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function spanHtml(span: Span): string {
  const text = escapeHtml(span.text);
  if (span.code) return `<code>${text}</code>`;
  if (span.bold) return `<strong>${text}</strong>`;
  if (span.italic) return `<em>${text}</em>`;
  return text;
}

/** Plain text: the emphasis markers are gone, the words and line breaks are not. */
function toText(blocks: Block[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
        case "paragraph":
        case "quote":
          return block.spans.map((span) => span.text).join("");
        case "list":
          return block.items.map((item, at) => `${block.ordered ? `${at + 1}.` : "-"} ${item.map((s) => s.text).join("")}`).join("\n");
        case "code":
          return block.text;
      }
    })
    .join("\n\n");
}

/** A self-contained document: one file with its styles inline, so it opens anywhere. */
function toHtml(blocks: Block[], title: string): string {
  const body = blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
          return `<h${block.level}>${block.spans.map(spanHtml).join("")}</h${block.level}>`;
        case "paragraph":
          return `<p>${block.spans.map(spanHtml).join("")}</p>`;
        case "quote":
          return `<blockquote>${block.spans.map(spanHtml).join("")}</blockquote>`;
        case "list":
          return block.ordered
            ? `<ol>${block.items.map((item) => `<li>${item.map(spanHtml).join("")}</li>`).join("")}</ol>`
            : `<ul>${block.items.map((item) => `<li>${item.map(spanHtml).join("")}</li>`).join("")}</ul>`;
        case "code":
          return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
      }
    })
    .join("\n");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 42rem; margin: 3rem auto; padding: 0 1.25rem; font: 16px/1.65 system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1,h2,h3,h4,h5,h6 { line-height: 1.25; margin: 1.6em 0 .5em; }
  code { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: .9em; }
  pre { padding: .75rem 1rem; overflow-x: auto; background: rgba(127,127,127,.12); border-radius: .5rem; }
  blockquote { margin: 1rem 0; padding-inline-start: 1rem; border-inline-start: 3px solid rgba(127,127,127,.4); color: inherit; opacity: .85; }
</style></head>
<body>${body}
</body></html>`;
}

exportRoutes.post("/", async (c) => {
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: `A markdown body and a format of md, txt, html or docx are required.`,
          details: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`),
        },
      },
      400,
    );
  }

  const { markdown, format } = parsed.data;
  const blocks = parseMarkdown(markdown);
  // A title from the first heading when the caller sends none - the filename then matches the document.
  const firstHeading = blocks.find((block) => block.kind === "heading");
  const title =
    parsed.data.title?.trim() ||
    (firstHeading && firstHeading.kind === "heading" ? firstHeading.spans.map((span) => span.text).join("") : "") ||
    "Waypoint answer";

  const filename = `${slugifyTitle(title)}.${format}`;
  /*
   * `docx` is bytes, the other three are strings, and Hono's `c.body` types them separately - copying
   * into a fresh `Uint8Array` also hands the runtime a plain ArrayBuffer-backed view rather than a
   * Node `Buffer` slice.
   */
  // No type annotation: `Uint8Array<ArrayBuffer>` is what Hono accepts, and widening it loses that.
  const body =
    format === "docx"
      ? new Uint8Array(toDocx(blocks))
      : format === "html"
        ? toHtml(blocks, title)
        : format === "txt"
          ? toText(blocks)
          : markdown;

  return c.body(body, 200, {
    "Content-Type": CONTENT_TYPES[format]!,
    // `filename*` as well as `filename`: a title with an accent or a CJK character is legal in a
    // filename and illegal in a bare header value.
    "Content-Disposition": `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  });
});
