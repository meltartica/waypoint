/**
 * `create_document`: the gateway's own way to hand back a file.
 *
 * The chat could already export an answer (see `routes/export.ts`), but the only way a MODEL could
 * produce a document was an MCP filesystem server - which is the wrong tool for the job twice over:
 * it writes to the gateway's own disk (where the sandbox allows nothing useful), and a per-request
 * MCP spawn kills the server between calls. Observed in a real turn: the model called
 * `mcp__filesystem__write_file`, the server exited, and the turn ended with "I tried to generate a
 * Lorem Ipsum document and save it, but the sandbox only permits writing to /app/packages".
 *
 * So the document is not a file on disk at all. The tool returns the artifact - title, format and the
 * Markdown body - and the transcript carries it: the answer renders as a download card, and the bytes
 * are made on demand by the same `/export` route the footer uses. Nothing is written, so there is
 * nothing to clean up, and it works from a container with a read-only filesystem.
 */
import type { ToolDefinition } from "@waypoint/types";

/** The formats `routes/export.ts` can render. Kept in one list, because two lists drift. */
export const DOCUMENT_FORMATS = ["docx", "html", "md", "txt"] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

export const CREATE_DOCUMENT_TOOL: ToolDefinition = {
  name: "create_document",
  description:
    "Put this answer in a downloadable file the person can open, send or print. Use it whenever they ask for a document, letter, contract, report, invoice, CV, essay or any file - and when the answer is something they will want to keep. The person gets a download link; the file is not saved anywhere else.",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "File name without an extension, for example 'Authorization letter'.",
      },
      format: {
        type: "string",
        enum: [...DOCUMENT_FORMATS],
        description: "docx for anything a person would send or print, md for notes, txt for plain text.",
      },
      content: {
        type: "string",
        description:
          "The whole document body in Markdown: headings, paragraphs, lists, bold. This is what the file will contain.",
      },
    },
    required: ["title", "format", "content"],
  },
};

/**
 * What the chat shell tells the model about documents, before it answers.
 *
 * Without this, a model that ignores the tool does the plausible thing and writes a script:
 * `pip install python-docx` / `python make_doc.py` - advice the user cannot follow, because the chat has
 * no shell on their machine and the gateway has no filesystem. Observed with `deepseek-v4-1-flash-1017`,
 * which has the tool available and simply did not call it.
 *
 * A system line rather than a tool-description tweak: the failure is the model's mental model of where
 * it is running, and that is what a system message addresses. It is added by the chat run route (which
 * is what asks for `documents: true`), so protocol callers - who never get the tool - never see it.
 */
export const DOCUMENT_INSTRUCTION =
  "When the person asks for a document, letter, report or any file, call create_document with the whole " +
  "body in Markdown - the chat turns it into a real .docx/.html/.md/.txt they can download. Never print a " +
  "script for them to run, never suggest installing a package, and never claim to have saved a file: this " +
  "chat has no shell and no filesystem on their machine. If you cannot call tools, write the document as " +
  "your answer instead, and it can be downloaded from the reply.";

/** What the transcript stores so the card can rebuild the file without asking the model again. */
export interface DocumentArtifact {
  title: string;
  format: DocumentFormat;
  markdown: string;
}

/** A cap on one document: the export route's own ceiling minus room for the rest of the turn. */
const MAX_CONTENT = 200_000;

/**
 * Validate and accept one document. Never throws - a malformed call is a tool RESULT the model can
 * correct, exactly like every other gateway tool.
 */
export function createDocument(args: unknown): { ok: boolean; content: string; document?: DocumentArtifact } {
  const raw = (args ?? {}) as { title?: unknown; format?: unknown; content?: unknown };
  const markdown = typeof raw.content === "string" ? raw.content : "";
  if (!markdown.trim()) {
    return { ok: false, content: JSON.stringify({ error: "content is required: the document body in Markdown." }) };
  }
  if (markdown.length > MAX_CONTENT) {
    return {
      ok: false,
      content: JSON.stringify({ error: `content is ${markdown.length} characters; the limit is ${MAX_CONTENT}.` }),
    };
  }

  // An unknown format is not worth failing over: Word is what a person opens, so that is the default.
  const requested = typeof raw.format === "string" ? raw.format.trim().toLowerCase() : "";
  const format: DocumentFormat = (DOCUMENT_FORMATS as readonly string[]).includes(requested)
    ? (requested as DocumentFormat)
    : "docx";
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 120) : "Waypoint document";

  const document: DocumentArtifact = { title, format, markdown };
  return {
    ok: true,
    // Said as a RESULT, not as prose: the model still owes the person an answer, and this tells it
    // the file exists so it does not repeat the whole document in the chat as well.
    content: JSON.stringify({
      created: `${title}.${format}`,
      note: "The file is attached to this answer as a download. Reply with a short summary; do not paste the document again.",
    }),
    document,
  };
}
