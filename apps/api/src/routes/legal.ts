import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { auditFrom, diff } from "../services/audit.js";
import {
  LIMITS,
  deleteLegalDocument,
  readLegalAdminView,
  readLegalContent,
  reorderLegalDocuments,
  resetLegalDocument,
  validateDocumentId,
  validateFooter,
  writeLegalDocument,
  writeLegalFooter,
} from "../services/legal.js";

/**
 * The legal documents the login page links to.
 *
 * Split across two routers because they have opposite audiences. The public one is read by
 * an unauthenticated page - the whole point is that a visitor can read the terms before
 * deciding to sign in - so it must not sit behind `authMiddleware`. The editing surface is
 * an admin one and is mounted under `/settings/legal`.
 *
 * The public response is what the login page RENDERS, not what the admin edits: a list of
 * documents with their sections already parsed, plus the footer sentence. Parsing on the
 * server is what lets the stored format stay a plain textarea while the client gets something
 * it can render directly, and it keeps one parser rather than a server copy for validation
 * and a client copy for output that can disagree about what a heading is.
 *
 * The list is an ARRAY rather than the two named documents this used to serve. That is the
 * whole point of the shape: the number of policies is the operator's decision, and a client
 * that renders a list does not need a new field when a third one appears.
 */
export const legalRoutes = new Hono();

legalRoutes.get("/", async (c) => {
  const content = await readLegalContent();
  /*
   * Deliberately NOT cached by the browser.
   *
   * It was `public, max-age=60` for about ten minutes, and the cost showed up immediately:
   * an operator saved new text, reloaded the login page, and read the old sentence - Chrome
   * had the previous response and no way to know it changed. Two primary-key lookups are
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
 * Write the footer sentence.
 *
 * Validated against the documents that exist right now, in both directions: a marker naming
 * nothing, and a document the sentence never names, are both rejected. The second is the one
 * that matters - a document nobody links to cannot be opened from the login page at all.
 */
legalAdminRoutes.put("/footer", requirePermission("settings.manage"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Send an object with the fields to change." } },
      400,
    );
  }

  const before = await readLegalAdminView();
  const result = validateFooter({ text: body.text }, before.documents.map((document) => document.id));
  if (!result.ok) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "The footer was rejected.", fields: result.errors } },
      400,
    );
  }

  await writeLegalFooter(result.value.text);
  const after = await readLegalAdminView();

  await auditFrom(c, {
    targetType: "settings",
    targetId: "legal.footer",
    targetLabel: "Login footer",
    action: "update",
    changes: diff({ text: before.footer.text }, { text: after.footer.text }),
  });

  return c.json({ success: true, data: after });
});

/**
 * Create or update one document.
 *
 * `:id` is the document's key: it is the footer marker, the URL segment and the array key, so
 * it is validated rather than trusted. Creating a document also appends its marker to the
 * footer (see `writeLegalDocument`), which is why this returns the whole view rather than the
 * document - the footer the page is showing has changed too.
 */
legalAdminRoutes.put("/documents/:id", requirePermission("settings.manage"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Send an object with the fields to change." } },
      400,
    );
  }

  const before = await readLegalAdminView();
  const result = await writeLegalDocument(c.req.param("id"), {
    title: body.title,
    body: body.body,
    link: body.link,
    logo: body.logo,
  });
  if (!result.ok) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "The document was rejected.", fields: result.errors } },
      400,
    );
  }

  const after = await readLegalAdminView();
  const id = validateDocumentId(c.req.param("id"));
  const key = id.ok ? id.value : c.req.param("id");
  const pick = (view: typeof after) => {
    const document = view.documents.find((entry) => entry.id === key);
    return document ? { title: document.title, body: document.body, link: document.link, logo: document.logo } : {};
  };

  await auditFrom(c, {
    targetType: "settings",
    targetId: `legal.${key}`,
    targetLabel: `Legal document: ${key}`,
    action: result.created ? "create" : "update",
    changes: diff(pick(before), pick(after)),
  });

  return c.json({ success: true, data: after });
});

/**
 * Remove one document.
 *
 * Its marker is stripped from the footer in the same operation, because a marker naming a
 * document that no longer exists renders as a link to nothing on the login page.
 */
legalAdminRoutes.delete("/documents/:id", requirePermission("settings.manage"), async (c) => {
  const id = validateDocumentId(c.req.param("id"));
  const key = id.ok ? id.value : c.req.param("id");
  const before = await readLegalAdminView();
  const removed = await deleteLegalDocument(c.req.param("id"));
  if (!removed) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: `There is no legal document called "${key}".` } },
      404,
    );
  }

  const after = await readLegalAdminView();

  await auditFrom(c, {
    targetType: "settings",
    targetId: `legal.${key}`,
    targetLabel: `Legal document: ${key}`,
    action: "delete",
    changes: diff(
      { documents: before.documents.map((document) => document.id) },
      { documents: after.documents.map((document) => document.id) },
    ),
  });

  return c.json({ success: true, data: after });
});

/** Put one document back to the shipped text. Only the templated ones have one. */
legalAdminRoutes.post("/documents/:id/reset", requirePermission("settings.manage"), async (c) => {
  const id = validateDocumentId(c.req.param("id"));
  const key = id.ok ? id.value : c.req.param("id");
  const before = await readLegalAdminView();
  const reset = await resetLegalDocument(c.req.param("id"));
  if (!reset) {
    return c.json(
      {
        success: false,
        error: { code: "NOT_FOUND", message: `"${key}" has no shipped text to reset to. Delete it instead.` },
      },
      404,
    );
  }

  const after = await readLegalAdminView();
  const pick = (view: typeof after) => {
    const document = view.documents.find((entry) => entry.id === key);
    return document ? { title: document.title, body: document.body } : {};
  };

  await auditFrom(c, {
    targetType: "settings",
    targetId: `legal.${key}`,
    targetLabel: `Legal document: ${key}`,
    action: "reset",
    changes: diff(pick(before), pick(after)),
  });

  return c.json({ success: true, data: after });
});

/**
 * Apply an explicit order.
 *
 * The list order is the order the footer's documents are listed in the settings page and the
 * order the login page would fall back to, so it is the operator's, not insertion order.
 */
legalAdminRoutes.put("/order", requirePermission("settings.manage"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  const before = await readLegalAdminView();
  const applied = await reorderLegalDocuments(body?.ids);
  if (!applied) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Send the document keys in the order you want." } },
      400,
    );
  }

  const after = await readLegalAdminView();

  await auditFrom(c, {
    targetType: "settings",
    targetId: "legal.order",
    targetLabel: "Legal document order",
    action: "update",
    changes: diff(
      { order: before.documents.map((document) => document.id) },
      { order: after.documents.map((document) => document.id) },
    ),
  });

  return c.json({ success: true, data: after });
});

export { LIMITS };
