import { prisma } from "./prisma.js";
import {
  DEFAULT_FOOTER_TEXT,
  LEGAL_TEMPLATE,
  LIMITS,
  appendFooterToken,
  parseSections,
  removeFooterToken,
  templateDocument,
  validateDocument,
  validateDocumentId,
  validateFooter,
  validateUrl,
  type LegalContent,
  type LegalDocumentContent,
  type LegalDocumentInput,
} from "./legal-text.js";

/**
 * Where the legal documents are kept.
 *
 * The format, the template and the rules live in `legal-text.ts`, which is pure and is what
 * the tests exercise. This file is only the storage: ONE row holding the list of documents,
 * plus one row holding the footer sentence.
 *
 * The list used to be a pair of fixed keys, `legal.terms` and `legal.privacy`, which is why
 * there could only ever be two documents. A single `legal.documents` array is what makes the
 * count the operator's decision: adding a policy is appending to an array, not adding a
 * column, a route and a card.
 *
 * The old keys are still READ, so an instance that has been running since the pair version
 * keeps the text its operator wrote instead of silently reverting to the template. The first
 * write of the new key deletes them, because from then on they are stale copies of documents
 * that live in the array.
 *
 * They are not in `instance-settings.ts` with the other tunables. That registry holds single
 * scalar values with bounds, rendered as one field each; a policy is a document, edited in a
 * textarea with its own validation, and putting it there would mean the registry grew a type
 * for "long text" that exists for exactly one row.
 */

const DOCUMENTS_KEY = "legal.documents";
const FOOTER_KEY = "legal.footer";
/** Written by the pair-of-documents version. Read for compatibility, never written again. */
const LEGACY_KEYS = ["legal.terms", "legal.privacy"] as const;

/* ------------------------------------------------------------------ reading */

/**
 * Coerce a stored row into documents.
 *
 * Deliberately LENIENT: this runs on the read path, so a stored document that fails a content
 * rule (a body with no heading, say) must still be shown and edited rather than vanishing from
 * the page that is supposed to fix it. Only the shape is enforced here, and the write path is
 * where the rules apply.
 */
function normalizeDocuments(raw: unknown): LegalDocumentInput[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const documents: LegalDocumentInput[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const id = validateDocumentId(row.id);
    if (!id.ok || seen.has(id.value)) continue;
    seen.add(id.value);

    const link = validateUrl(row.link);
    const logo = validateUrl(row.logo);
    documents.push({
      id: id.value,
      title: typeof row.title === "string" ? row.title : "",
      body: typeof row.body === "string" ? row.body.replace(/\r\n/g, "\n") : "",
      link: link.ok ? link.value : "",
      logo: logo.ok ? logo.value : "",
    });
    if (documents.length >= LIMITS.documents) break;
  }

  return documents;
}

/** The documents an instance has, from the array, or from the legacy pair, or the template. */
function documentsFrom(rows: Map<string, unknown>): LegalDocumentInput[] {
  const raw = rows.get(DOCUMENTS_KEY);

  /*
   * A stored array is authoritative even when it is EMPTY. Falling back to the template on an
   * empty array would resurrect `terms` and `privacy` the moment an operator deleted the last
   * document, which is a deletion that silently undoes itself.
   */
  if (Array.isArray(raw)) return normalizeDocuments(raw);

  /*
   * No array yet. The legacy pair is read first and the template second, per document, so an
   * operator who customised only the terms keeps their terms and gets the shipped privacy
   * policy rather than an empty one.
   */
  return LEGAL_TEMPLATE.documents.map((template) => {
    const legacy = rows.get(`legal.${template.id}`) as { title?: unknown; body?: unknown } | undefined;
    return {
      id: template.id,
      title: typeof legacy?.title === "string" && legacy.title.trim() ? legacy.title.trim() : template.title,
      body: typeof legacy?.body === "string" && legacy.body.trim() ? legacy.body : template.body,
      link: "",
      logo: "",
    };
  });
}

function footerTextFrom(rows: Map<string, unknown>): string {
  const row = rows.get(FOOTER_KEY) as { text?: unknown } | undefined;
  return typeof row?.text === "string" && row.text.trim() ? row.text : DEFAULT_FOOTER_TEXT;
}

async function readRows(): Promise<Map<string, unknown>> {
  const rows = await prisma.systemSetting.findMany({
    where: { key: { in: [DOCUMENTS_KEY, FOOTER_KEY, ...LEGACY_KEYS] } },
    select: { key: true, value: true },
  });
  return new Map(rows.map((row) => [row.key, row.value]));
}

/** One stored document, as the login page renders it. */
function toContent(document: LegalDocumentInput): LegalDocumentContent {
  const template = templateDocument(document.id);
  const body = document.body.trim() ? document.body : (template?.body ?? "");
  return {
    id: document.id,
    title: document.title.trim() || template?.title || document.id,
    sections: parseSections(body),
    link: document.link || null,
    logo: document.logo || null,
  };
}

/**
 * The public content.
 *
 * Called on every login-page load, so it is two primary-key lookups and no joins. A request
 * that cannot reach the database must not take the login page with it: the defaults are
 * always shippable, so a failure degrades to the template rather than to a blank page.
 */
export async function readLegalContent(): Promise<LegalContent> {
  let rows = new Map<string, unknown>();
  try {
    rows = await readRows();
  } catch {
    rows = new Map();
  }

  return {
    documents: documentsFrom(rows).map(toContent),
    footer: { text: footerTextFrom(rows) },
  };
}

export interface LegalAdminDocument {
  id: string;
  title: string;
  body: string;
  link: string;
  logo: string;
  /** True for the documents this build ships with, which are the ones that can be reset. */
  templated: boolean;
  /** True when the stored text differs from the shipped text, or the document is the operator's own. */
  customized: boolean;
}

export interface LegalAdminView {
  documents: LegalAdminDocument[];
  footer: { text: string; source: "default" | "stored" };
  /** The shipped text, so the page can insert or reset to it without holding a copy. */
  template: {
    documents: { id: string; title: string; body: string }[];
    footer: { text: string };
  };
  limits: typeof LIMITS;
}

/** The editable view: the stored raw text, not the parsed sections. */
export async function readLegalAdminView(): Promise<LegalAdminView> {
  const rows = await readRows();
  const documents = documentsFrom(rows);
  const footerRow = rows.get(FOOTER_KEY) as { text?: unknown } | undefined;

  return {
    documents: documents.map((document) => {
      const template = templateDocument(document.id);
      return {
        ...document,
        templated: template !== null,
        customized:
          template === null ||
          document.title !== template.title ||
          document.body !== template.body ||
          document.link !== "" ||
          document.logo !== "",
      };
    }),
    footer: {
      text: footerTextFrom(rows),
      source: footerRow ? "stored" : "default",
    },
    template: {
      documents: LEGAL_TEMPLATE.documents.map((document) => ({ ...document })),
      footer: { text: LEGAL_TEMPLATE.footer.text },
    },
    limits: LIMITS,
  };
}

/* ------------------------------------------------------------------ writing */

/**
 * Store the operator's own text.
 *
 * The BODY is stored rather than the parsed sections, deliberately: parsing happens on read,
 * so a later fix to `parseSections` reaches text that was written before it, and the settings
 * page can hand back exactly what was typed instead of a re-serialisation that might not
 * round-trip (hard-wrapped lines, for instance, are joined when rendered).
 */
async function writeDocuments(documents: LegalDocumentInput[]): Promise<void> {
  const value = documents.map((document) => ({
    id: document.id,
    title: document.title,
    body: document.body,
    link: document.link,
    logo: document.logo,
  }));

  await prisma.systemSetting.upsert({
    where: { key: DOCUMENTS_KEY },
    create: { key: DOCUMENTS_KEY, value: value as never },
    update: { value: value as never },
  });

  /*
   * The legacy pair is now a stale copy of documents that live in the array, so it is removed
   * rather than left to be resurrected by a later read if the array is ever emptied.
   */
  await prisma.systemSetting.deleteMany({ where: { key: { in: [...LEGACY_KEYS] } } });
}

export async function writeLegalFooter(text: string): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key: FOOTER_KEY },
    create: { key: FOOTER_KEY, value: { text } as never },
    update: { value: { text } as never },
  });
}

export type DocumentWriteResult =
  | { ok: true; created: boolean }
  | { ok: false; errors: Record<string, string> };

/**
 * Create or update one document.
 *
 * A NEW document also gets its marker appended to the footer, because the footer has to name
 * every document for it to be reachable from the login page. Doing that here rather than in
 * the page means the invariant holds for any caller, and it is why adding a document is one
 * click instead of "add it, then remember to edit the sentence".
 */
export async function writeLegalDocument(
  rawId: unknown,
  input: { title?: unknown; body?: unknown; link?: unknown; logo?: unknown },
): Promise<DocumentWriteResult> {
  const id = validateDocumentId(rawId);
  if (!id.ok) return { ok: false, errors: { id: id.error } };

  const checked = validateDocument(input);
  if (!checked.ok) return { ok: false, errors: checked.errors };

  const rows = await readRows();
  const documents = documentsFrom(rows);
  const index = documents.findIndex((document) => document.id === id.value);

  if (index === -1 && documents.length >= LIMITS.documents) {
    return {
      ok: false,
      errors: { id: `This instance already has ${LIMITS.documents} documents, which is the limit.` },
    };
  }

  const document: LegalDocumentInput = {
    id: id.value,
    title: checked.value.title,
    body: checked.value.body,
    link: checked.value.link,
    logo: checked.value.logo,
  };

  if (index === -1) documents.push(document);
  else documents[index] = document;

  await writeDocuments(documents);

  if (index === -1) {
    const footer = footerTextFrom(rows);
    const next = appendFooterToken(footer, id.value);
    if (next !== footer) await writeLegalFooter(next);
  }

  return { ok: true, created: index === -1 };
}

/**
 * Remove one document, and its marker from the footer.
 *
 * Leaving the marker behind would point the login page at a document that no longer exists,
 * which is a dead link on the one page every visitor sees.
 */
export async function deleteLegalDocument(rawId: unknown): Promise<boolean> {
  const id = validateDocumentId(rawId);
  if (!id.ok) return false;

  const rows = await readRows();
  const documents = documentsFrom(rows);
  const remaining = documents.filter((document) => document.id !== id.value);
  if (remaining.length === documents.length) return false;

  await writeDocuments(remaining);

  const footer = footerTextFrom(rows);
  const next = removeFooterToken(footer, id.value);
  if (next !== footer) await writeLegalFooter(next);

  return true;
}

/**
 * Put one document back to the text this build ships with.
 *
 * Only the two templated documents have a template; a document the operator added has nothing
 * to reset to, so the answer is `false` and the page offers Delete instead.
 */
export async function resetLegalDocument(rawId: unknown): Promise<boolean> {
  const id = validateDocumentId(rawId);
  if (!id.ok) return false;
  const template = templateDocument(id.value);
  if (!template) return false;

  const rows = await readRows();
  const documents = documentsFrom(rows);
  const index = documents.findIndex((document) => document.id === id.value);
  if (index === -1) return false;

  documents[index] = { id: template.id, title: template.title, body: template.body, link: "", logo: "" };
  await writeDocuments(documents);
  return true;
}

/**
 * Apply an explicit order.
 *
 * Ids the caller did not mention keep their relative order at the end, and ids that do not
 * exist are ignored: a reorder from a page that was open while a document was deleted must
 * not fail, and it must not drop the documents it never heard about.
 */
export async function reorderLegalDocuments(ids: unknown): Promise<boolean> {
  if (!Array.isArray(ids)) return false;

  const rows = await readRows();
  const documents = documentsFrom(rows);
  const byId = new Map(documents.map((document) => [document.id, document]));
  const ordered: LegalDocumentInput[] = [];

  for (const raw of ids) {
    const id = validateDocumentId(raw);
    if (!id.ok) continue;
    const document = byId.get(id.value);
    if (!document) continue;
    ordered.push(document);
    byId.delete(id.value);
  }
  for (const document of byId.values()) ordered.push(document);

  if (ordered.length !== documents.length) return false;
  await writeDocuments(ordered);
  return true;
}

/* Re-exported so the route has one import and the split stays an implementation detail. */
export {
  DEFAULT_FOOTER_TEXT,
  DEFAULT_PRIVACY_BODY,
  DEFAULT_TERMS_BODY,
  DEFAULT_TITLES,
  FOOTER_PRIVACY_TOKEN,
  FOOTER_TERMS_TOKEN,
  LEGAL_TEMPLATE,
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
} from "./legal-text.js";
export type {
  LegalContent,
  LegalDocumentContent,
  LegalDocumentId,
  LegalDocumentInput,
  LegalFooter,
  LegalSection,
  ValidDocument,
  Validated,
} from "./legal-text.js";
