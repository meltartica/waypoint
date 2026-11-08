import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { auditFrom, diff } from "../services/audit.js";
import {
  LIMITS,
  readLegalAdminView,
  readLegalContent,
  resetLegal,
  validateDocument,
  validateFooter,
  writeLegalDocument,
  writeLegalFooter,
  type LegalDocumentName,
} from "../services/legal.js";

/**
 * The two documents the login page links to.
 *
 * Split across two routers because they have opposite audiences. The public one is read by
 * an unauthenticated page - the whole point is that a visitor can read the terms before
 * deciding to sign in - so it must not sit behind `authMiddleware`. The editing surface is
 * an admin one and is mounted under `/settings/legal`.
 *
 * The public response is what the login page RENDERS, not what the admin edits: sections of
 * headings and paragraphs, already parsed. Parsing on the server is what lets the stored
 * format stay a plain textarea while the client gets something it can render directly, and
 * it keeps one parser rather than a server copy for validation and a client copy for output
 * that can disagree about what a heading is.
 */
export const legalRoutes = new Hono();

legalRoutes.get("/", async (c) => {
  const content = await readLegalContent();
  /*
   * Deliberately NOT cached by the browser.
   *
   * It was `public, max-age=60` for about ten minutes, and the cost showed up immediately:
   * an operator saved new text, reloaded the login page, and read the old sentence - Chrome
   * had the previous response and no way to know it changed. Three primary-key lookups are
   * cheaper than a class of "my edit did not apply" bug, and the client already dedupes the
   * request for the session with its own query cache.
   */
  c.header("Cache-Control", "no-store");
  return c.json({ success: true, data: content });
});

export const legalAdminRoutes = new Hono();

legalAdminRoutes.use("*", authMiddleware);

/** Read access is `usage.view`, matching the instance-settings surface next door. */
legalAdminRoutes.get("/", requirePermission("usage.view"), async (c) => {
  return c.json({ success: true, data: await readLegalAdminView() });
});

/**
 * Write one document or the footer.
 *
 * `:name` is validated against a fixed list rather than trusted: it selects which row to
 * write, so an arbitrary value would be a way to write into any setting key.
 */
legalAdminRoutes.put("/:name", requirePermission("settings.manage"), async (c) => {
  const name = c.req.param("name");
  if (name !== "terms" && name !== "privacy" && name !== "footer") {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: `There is no legal document called "${name}".` } },
      404,
    );
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Send an object with the fields to change." } },
      400,
    );
  }

  const before = await readLegalAdminView();

  if (name === "footer") {
    const result = validateFooter({ text: body.text });
    if (!result.ok) {
      return c.json(
        { success: false, error: { code: "VALIDATION_ERROR", message: "The footer was rejected.", fields: result.errors } },
        400,
      );
    }
    await writeLegalFooter({ text: (result.value as { text: string }).text });
  } else {
    const result = validateDocument(name as LegalDocumentName, { title: body.title, body: body.body });
    if (!result.ok) {
      return c.json(
        { success: false, error: { code: "VALIDATION_ERROR", message: "The document was rejected.", fields: result.errors } },
        400,
      );
    }
    /*
     * The RAW text is written, not the parsed sections. Sections are derived on read, so a
     * parser fix reaches text written before it, and the settings page hands back exactly
     * what the operator typed rather than a re-serialisation of it.
     */
    const valid = result.value as { title: string; body: string };
    await writeLegalDocument(name as LegalDocumentName, { title: valid.title, body: valid.body });
  }

  const after = await readLegalAdminView();
  const pick = (view: typeof after) =>
    name === "footer" ? { text: view.footer.text } : { title: view[name as LegalDocumentName].title, body: view[name as LegalDocumentName].body };

  await auditFrom(c, {
    targetType: "settings",
    targetId: `legal.${name}`,
    targetLabel: name === "footer" ? "Login footer" : `Legal document: ${name}`,
    action: "update",
    changes: diff(pick(before), pick(after)),
  });

  return c.json({ success: true, data: after });
});

/** Reset one document to the shipped template by deleting its stored row. */
legalAdminRoutes.delete("/:name", requirePermission("settings.manage"), async (c) => {
  const name = c.req.param("name");
  if (name !== "terms" && name !== "privacy" && name !== "footer") {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: `There is no legal document called "${name}".` } },
      404,
    );
  }

  await resetLegal(name);
  const after = await readLegalAdminView();

  await auditFrom(c, {
    targetType: "settings",
    targetId: `legal.${name}`,
    targetLabel: name === "footer" ? "Login footer" : `Legal document: ${name}`,
    action: "reset",
    changes: diff(
      name === "footer" ? { text: "" } : { title: "", body: "" },
      name === "footer"
        ? { text: after.footer.text }
        : { title: after[name as LegalDocumentName].title, body: after[name as LegalDocumentName].body },
    ),
  });

  return c.json({ success: true, data: after });
});

export { LIMITS };
