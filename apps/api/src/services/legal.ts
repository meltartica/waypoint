import { prisma } from "./prisma.js";
import {
  DEFAULT_FOOTER_TEXT,
  DEFAULT_TITLES,
  LEGAL_TEMPLATE,
  LIMITS,
  parseSections,
  type LegalContent,
  type LegalDocumentContent,
  type LegalDocumentName,
  type LegalFooter,
} from "./legal-text.js";

/**
 * Where the legal documents are kept.
 *
 * The format, the template and the rules live in `legal-text.ts`, which is pure and is what
 * the tests exercise. This file is only the storage: three rows in `system_settings`, keyed
 * per document so one can be reset without touching the others.
 *
 * They are not in `instance-settings.ts` with the other tunables. That registry holds single
 * scalar values with bounds, rendered as one field each; a policy is a document, edited in a
 * textarea with its own validation, and putting it there would mean the registry grew a type
 * for "long text" that exists for exactly three rows.
 */

const KEYS: Record<LegalDocumentName | "footer", string> = {
  terms: "legal.terms",
  privacy: "legal.privacy",
  footer: "legal.footer",
};

/** What a stored row holds. Both shapes live in `system_settings` as JSON. */
interface StoredDocument {
  title?: unknown;
  body?: unknown;
}
interface StoredFooter {
  text?: unknown;
}

function asDocument(raw: unknown, name: LegalDocumentName): LegalDocumentContent {
  const row = (raw ?? {}) as StoredDocument;
  const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : DEFAULT_TITLES[name];
  const body = typeof row.body === "string" && row.body.trim() ? row.body : LEGAL_TEMPLATE[name].body;
  const sections = parseSections(body);
  return {
    title,
    /* An unparseable stored body would render as an empty dialog; fall back to the template. */
    sections: sections.length > 0 ? sections : parseSections(LEGAL_TEMPLATE[name].body),
  };
}

/**
 * The public content.
 *
 * Called on every login-page load, so it is three primary-key lookups and no joins. A request
 * that cannot reach the database must not take the login page with it: the defaults are
 * always shippable, so a failure degrades to the template rather than to a blank page.
 */
export async function readLegalContent(): Promise<LegalContent> {
  let rows: { key: string; value: unknown }[] = [];
  try {
    rows = await prisma.systemSetting.findMany({
      where: { key: { in: Object.values(KEYS) } },
      select: { key: true, value: true },
    });
  } catch {
    rows = [];
  }

  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const footerRow = (byKey.get(KEYS.footer) ?? null) as StoredFooter | null;
  const storedText = typeof footerRow?.text === "string" ? footerRow.text : "";

  return {
    terms: asDocument(byKey.get(KEYS.terms), "terms"),
    privacy: asDocument(byKey.get(KEYS.privacy), "privacy"),
    footer: { text: storedText || DEFAULT_FOOTER_TEXT },
  };
}

export interface LegalAdminView {
  terms: { title: string; body: string; source: "default" | "stored" };
  privacy: { title: string; body: string; source: "default" | "stored" };
  footer: { text: string; source: "default" | "stored" };
  /** The shipped text, so the page can insert or reset to it without holding a copy. */
  template: {
    terms: { title: string; body: string };
    privacy: { title: string; body: string };
    footer: { text: string };
  };
  limits: typeof LIMITS;
}

/** The editable view: the stored raw text, not the parsed sections. */
export async function readLegalAdminView(): Promise<LegalAdminView> {
  const rows = await prisma.systemSetting.findMany({
    where: { key: { in: Object.values(KEYS) } },
    select: { key: true, value: true },
  });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const stored = new Set(rows.map((row) => row.key));

  const document = (name: LegalDocumentName) => {
    const row = (byKey.get(KEYS[name]) ?? null) as StoredDocument | null;
    const title = typeof row?.title === "string" ? row.title : "";
    const body = typeof row?.body === "string" ? row.body : "";
    return {
      title: title || DEFAULT_TITLES[name],
      body: body || LEGAL_TEMPLATE[name].body,
      source: (stored.has(KEYS[name]) ? "stored" : "default") as "default" | "stored",
    };
  };

  const footerRow = (byKey.get(KEYS.footer) ?? null) as StoredFooter | null;
  return {
    terms: document("terms"),
    privacy: document("privacy"),
    footer: {
      text: typeof footerRow?.text === "string" ? footerRow.text : DEFAULT_FOOTER_TEXT,
      source: stored.has(KEYS.footer) ? "stored" : "default",
    },
    template: {
      terms: { title: LEGAL_TEMPLATE.terms.title, body: LEGAL_TEMPLATE.terms.body },
      privacy: { title: LEGAL_TEMPLATE.privacy.title, body: LEGAL_TEMPLATE.privacy.body },
      footer: { text: LEGAL_TEMPLATE.footer.text },
    },
    limits: LIMITS,
  };
}

/**
 * Store the operator's own text.
 *
 * The BODY is stored rather than the parsed sections, deliberately: parsing happens on read,
 * so a later fix to `parseSections` reaches text that was written before it, and the settings
 * page can hand back exactly what was typed instead of a re-serialisation that might not
 * round-trip (hard-wrapped lines, for instance, are joined when rendered).
 */
export async function writeLegalDocument(
  name: LegalDocumentName,
  value: { title: string; body: string },
): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key: KEYS[name] },
    update: { value: { title: value.title, body: value.body } },
    create: { key: KEYS[name], value: { title: value.title, body: value.body } },
  });
}

export async function writeLegalFooter(value: LegalFooter): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key: KEYS.footer },
    update: { value: { text: value.text } },
    create: { key: KEYS.footer, value: { text: value.text } },
  });
}

/** Remove the stored row, which is what makes the document fall back to the template. */
export async function resetLegal(name: LegalDocumentName | "footer"): Promise<void> {
  await prisma.systemSetting.deleteMany({ where: { key: KEYS[name] } });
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
  parseSections,
  validateDocument,
  validateFooter,
} from "./legal-text.js";
export type {
  LegalDocumentContent,
  LegalDocumentName,
  LegalFooter,
  LegalSection,
  LegalValidation,
  ValidDocument,
} from "./legal-text.js";
