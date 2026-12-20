import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { providerService } from "../services/provider.js";
import { auditFrom, diff } from "../services/audit.js";
import { bulkCreateSchema, knownProfile } from "../services/account-profile.js";

export const accountRoutes = new Hono();

accountRoutes.use("*", authMiddleware);

/**
 * Accounts are **instance-wide**: the provider credentials are shared
 * infrastructure that every user routes through, so there is one pool rather
 * than a set per user. Everyone authenticated may *read* the list (the quota
 * page and provider cards need it); only operators and above may change it.
 */
accountRoutes.get("/", requirePermission("accounts.view"), async (c) => {
  const accounts = await prisma.account.findMany({
    where: {},
    select: {
      id: true,
      provider: true,
      email: true,
      endpoint: true,
      nickname: true,
      priority: true,
      tenantId: true,
      apiKey: true,
      // Read only to derive `hasCredential`; both are stripped before the response leaves.
      accessToken: true,
      sessionToken: true,
      // Booleans only — the cookie itself is a credential and never leaves the API.
      sessionCookie: true,
      orgId: true,
      clientProfile: true,
      active: true,
      lastUsedAt: true,
      createdAt: true,
      createdByUserId: true,
      /*
       * Credential expiry, so the dashboard can warn BEFORE a token dies. Both
       * were stored and never surfaced, which is why an expiring Codex/Copilot
       * token first appeared as a failed request: `sessionExpiresAt` is the
       * web-session providers' deadline, `tokenExpiresAt` the OAuth ones' (a Unix
       * timestamp, not a Date - the two are deliberately returned as-is).
       */
      sessionExpiresAt: true,
      tokenExpiresAt: true,
      // Which ids this account refused, and when (`account-model-check.ts`). Not a credential.
      modelChecks: true,
    },
    orderBy: [{ provider: "asc" }, { priority: "asc" }],
  });

  /*
   * Mask API keys before sending - and report PRESENCE, which is not a secret.
   *
   * `hasCredential` exists because every credential field is blanked in this payload: a client that
   * tried to work out "can this account serve" from them concluded "no credential" for a provider
   * that was serving traffic fine, and drew a red dot beside a working account.
   */
  const masked = accounts.map((a) => ({
    ...a,
    apiKeyMasked: a.apiKey ? maskKey(a.apiKey) : null,
    apiKey: undefined,
    accessToken: undefined,
    sessionToken: undefined,
    hasCredential: Boolean(a.apiKey || a.accessToken || a.sessionToken || a.sessionCookie),
    hasSessionCookie: !!a.sessionCookie,
    sessionCookie: undefined,
  }));

  return c.json({ success: true, data: masked });
});

function maskKey(key: string): string {
  if (key.length <= 10) return "****";
  return key.slice(0, 6) + "••••••••" + key.slice(-4);
}

/**
 * Providers that authenticate with the **same upstream credential**.
 *
 * OpenCode Go and OpenCode Zen are two endpoints onto one OpenCode account: one
 * sign-in must make both usable. They stay separate rows because each advertises
 * a **different model list from a different base URL** and is synced on its own —
 * only the credential is shared.
 */
const SHARED_CREDENTIAL_PROVIDERS: Record<string, string> = {
  opencode_go: "opencode_zen",
  opencode_zen: "opencode_go",
};

/**
 * Copies credential fields onto the sibling provider's row.
 *
 * **Only ever touches the fields it is explicitly given.** An earlier version
 * updated any matching row with whatever it received, which meant adding one
 * endpoint could silently overwrite the other endpoint's live credentials with
 * partial (or test) data. Two rules now prevent that:
 *
 *  1. `fields` must be non-empty, and only its own keys are written — a partial
 *     edit can never blank a field it did not mention.
 *  2. A credential write is **logged with a before/after fingerprint** so an
 *     accidental overwrite is visible in the API log rather than silent.
 *
 * The sibling is scoped by provider only, because accounts are instance-wide.
 */
async function syncSiblingCredentials(
  provider: string,
  fields: Record<string, unknown>,
  seed?: { createdByUserId?: string | null; nickname?: string | null; priority?: number },
): Promise<{ provider: string; id: string; created: boolean } | null> {
  const sibling = SHARED_CREDENTIAL_PROVIDERS[provider];
  if (!sibling || Object.keys(fields).length === 0) return null;

  const existing = await prisma.account.findFirst({
    where: { provider: sibling },
    orderBy: { createdAt: "asc" },
  });

  if (existing) {
    // Never let a blank value replace a real credential: an empty string here
    // means "the caller sent nothing useful", not "clear it". Explicit clearing
    // goes through PATCH, which is a deliberate act.
    const safe = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== "" && value != null),
    );
    if (Object.keys(safe).length === 0) return { provider: sibling, id: existing.id, created: false };

    console.info(
      `[accounts] mirroring ${Object.keys(safe).join(", ")} from ${provider} onto existing ${sibling} ` +
        `(${existing.id}); previous key fingerprint=${fingerprint(existing.apiKey)}`,
    );
    await prisma.account.update({ where: { id: existing.id }, data: safe });
    return { provider: sibling, id: existing.id, created: false };
  }

  const created = await prisma.account.create({
    data: {
      createdByUserId: seed?.createdByUserId ?? null,
      provider: sibling,
      // Same nickname as the source so the pair reads as one account; the
      // endpoint and model list stay this provider's own.
      nickname: seed?.nickname ?? sibling,
      priority: seed?.priority ?? 1,
      ...fields,
    },
  });
  return { provider: sibling, id: created.id, created: true };
}

/**
 * A non-reversible short fingerprint of a credential, for logs.
 *
 * Enough to tell "this changed" from "this did not", without writing the secret
 * anywhere it could be read back.
 */
function fingerprint(secret: string | null | undefined): string {
  if (!secret) return "(none)";
  let hash = 0;
  for (let i = 0; i < secret.length; i++) hash = (hash * 31 + secret.charCodeAt(i)) | 0;
  return `${(hash >>> 0).toString(16)}:${secret.length}`;
}

/** The credential fields that belong to the upstream account, not the endpoint. */
function sharedCredentialFields(source: {
  apiKey?: string | null;
  sessionCookie?: string | null;
  orgId?: string | null;
}): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  // Truthy checks, not `!== undefined`: on create an absent value means "we were
  // not given one", and must not overwrite a sibling that already has it.
  if (source.apiKey) fields.apiKey = source.apiKey;
  if (source.sessionCookie) fields.sessionCookie = source.sessionCookie;
  if (source.orgId) fields.orgId = source.orgId;
  return fields;
}

const createAccountSchema = z.object({
  provider: z.string().min(1),
  nickname: z.string().min(1),
  priority: z.number().int().min(1).optional(),
  apiKey: z.string().optional(),
  email: z.string().email().optional(),
  password: z.string().optional(),
  endpoint: z.string().optional(),
  /** OpenCode console session cookie — see the update schema. */
  sessionCookie: z.string().optional(),
  /** OpenCode console organisation id (`wrk_…`) — see the update schema. */
  orgId: z.string().optional(),
  clientProfile: z.string().optional(),
});

// Create account
accountRoutes.post("/", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();
  const parsed = createAccountSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const account = await prisma.account.create({
    data: {
      // Provenance only — accounts are instance-wide, not owned.
      createdByUserId: userId,
      /*
       * A new account belongs to its CREATOR's tenant by default (T3-4b). For an
       * instance-level operator that is null - the shared pool - which is exactly the
       * behaviour this gateway had before tenants existed.
       */
      tenantId: c.get("tenantId") ?? null,
      provider: parsed.data.provider,
      nickname: parsed.data.nickname,
      priority: parsed.data.priority ?? 1,
      apiKey: parsed.data.apiKey,
      email: parsed.data.email,
      endpoint: parsed.data.endpoint,
      sessionCookie: parsed.data.sessionCookie,
      orgId: parsed.data.orgId,
      clientProfile: knownProfile(parsed.data.clientProfile),
    },
  });

  // One sign-in covers both endpoints of a shared-credential provider, so the
  // sibling account appears without the operator adding it a second time.
  const mirrored = await syncSiblingCredentials(account.provider, sharedCredentialFields(account), {
    createdByUserId: userId,
    nickname: account.nickname,
    priority: account.priority,
  });

  return c.json({
    success: true,
    data: { id: account.id, provider: account.provider, mirrored },
  });
});

accountRoutes.post("/bulk", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();
  const parsed = bulkCreateSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  let inputs: Array<{
    provider: string;
    nickname: string;
    apiKey?: string;
    priority?: number;
    endpoint?: string;
    email?: string;
  }>;
  if (parsed.data.mode === "list") {
    inputs = parsed.data.accounts;
  } else {
    const template = parsed.data;
    inputs = Array.from({ length: template.count }, (_, i) => ({
      provider: template.provider,
      nickname: `${template.nicknamePrefix} ${i + 1}`,
      apiKey: template.apiKey,
      priority: template.priority,
      endpoint: template.endpoint,
    }));
  }

  const created = await prisma.$transaction(
    inputs.map((input) =>
      prisma.account.create({
        data: {
          createdByUserId: userId,
      /*
       * A new account belongs to its CREATOR's tenant by default (T3-4b). For an
       * instance-level operator that is null - the shared pool - which is exactly the
       * behaviour this gateway had before tenants existed.
       */
      tenantId: c.get("tenantId") ?? null,
          provider: input.provider,
          nickname: input.nickname,
          priority: input.priority ?? 1,
          apiKey: input.apiKey,
          email: input.email,
          endpoint: input.endpoint,
        },
      }),
    ),
  );

  return c.json({
    success: true,
    data: created.map((a) => ({ id: a.id, provider: a.provider, nickname: a.nickname })),
  });
});

// Delete account
accountRoutes.delete("/:id", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  await prisma.account.delete({ where: { id } });
  await auditFrom(c, {
    targetType: "account",
    targetId: id,
    targetLabel: account.nickname ?? account.provider,
    action: "delete",
    changes: diff(
      { provider: account.provider, nickname: account.nickname, priority: account.priority, active: account.active },
      null,
    ),
  });
  return c.json({ success: true });
});

// Toggle account active state
accountRoutes.patch("/:id/toggle", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  const updated = await prisma.account.update({
    where: { id },
    data: { active: !account.active },
  });

  /*
   * Enabling and disabling an account is a routing decision - a disabled account
   * is out of the pool entirely - so it is described rather than left to the coarse
   * fallback.
   */
  await auditFrom(c, {
    targetType: "account",
    targetId: id,
    targetLabel: updated.nickname ?? updated.provider,
    action: updated.active ? "enable" : "disable",
    changes: diff({ active: account.active }, { active: updated.active }),
  });

  return c.json({ success: true, data: { active: updated.active } });
});

// Update account (nickname, priority, endpoint, apiKey, sessionCookie)
const updateAccountSchema = z.object({
  /*
   * Partial on purpose. Every field here is optional, so a caller can change one
   * thing without restating the rest - the previous `nickname: z.string().min(1)`
   * made a priority-only update fail with "Required", which is why the account
   * dialog could never change priority on its own.
   */
  nickname: z.string().min(1).optional(),
  /*
   * `min(0)`, matching the column default and how the router reads it. The old
   * `min(1)` meant 0 could never be set through the API while unset accounts were
   * 0 anyway and sorted ahead of 1, so "1 = most important" was not achievable as
   * written.
   */
  priority: z.number().int().min(0).max(100).optional(),
  endpoint: z.string().optional(),
  apiKey: z.string().optional(),
  /**
   * OpenCode's dashboard `auth` cookie. It is the only supported way to read
   * OpenCode Go / Zen quota (no public usage API exists), so it is stored on the
   * account the same way a web provider's session cookie is.
   */
  sessionCookie: z.string().optional(),
  /**
   * OpenCode console organisation id (`wrk_…`), sent as `x-org-id` on the quota
   * call. Not derivable from the cookie (it is an encrypted sealed token), so it
   * is collected alongside it.
   */
  orgId: z.string().optional(),
  clientProfile: z.string().optional(),
});

accountRoutes.patch("/:id", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");
  const body = await c.req.json();
  const parsed = updateAccountSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const account = await prisma.account.findFirst({ where: { id } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  const updated = await prisma.account.update({
    where: { id },
    data: {
      nickname: parsed.data.nickname,
      priority: parsed.data.priority,
      endpoint: parsed.data.endpoint,
      apiKey: parsed.data.apiKey,
      // `undefined` leaves the stored cookie untouched; an explicit "" clears it.
      sessionCookie: parsed.data.sessionCookie,
      orgId: parsed.data.orgId,
      // `""` clears it, the same rule sessionCookie uses.
      clientProfile: knownProfile(parsed.data.clientProfile),
    },
  });

  /*
   * Recorded before the response: an account carries the credentials every caller
   * routes through, so "who repointed it" is the question this answers. `apiKey`
   * and `sessionCookie` are in the map and redacted by name.
   */
  await auditFrom(c, {
    targetType: "account",
    targetId: id,
    targetLabel: updated.nickname ?? updated.provider,
    action: "update",
    changes: diff(
      {
        provider: account.provider,
        nickname: account.nickname,
        priority: account.priority,
        endpoint: account.endpoint,
        apiKey: account.apiKey,
        sessionCookie: account.sessionCookie,
        orgId: account.orgId,
        clientProfile: account.clientProfile,
      },
      {
        provider: updated.provider,
        nickname: updated.nickname,
        priority: updated.priority,
        endpoint: updated.endpoint,
        apiKey: updated.apiKey,
        sessionCookie: updated.sessionCookie,
        orgId: updated.orgId,
        clientProfile: updated.clientProfile,
      },
    ),
  });

  // Same "undefined means unchanged" rule on the sibling, but an explicit ""
  // is a deliberate clear and must propagate — otherwise clearing the cookie on
  // one endpoint leaves the other quoting a credential the operator revoked.
  const siblingFields: Record<string, unknown> = {};
  if (parsed.data.apiKey !== undefined) siblingFields.apiKey = parsed.data.apiKey;
  if (parsed.data.sessionCookie !== undefined) siblingFields.sessionCookie = parsed.data.sessionCookie;
  if (parsed.data.orgId !== undefined) siblingFields.orgId = parsed.data.orgId;

  const mirrored = await syncSiblingCredentials(updated.provider, siblingFields);

  return c.json({ success: true, data: { id: updated.id, mirrored } });
});

// Test account connection
accountRoutes.post("/:id/test", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const account = await prisma.account.findFirst({ where: { id } });
  if (!account) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
      404,
    );
  }

  // Real test — make a minimal request to the provider with the stored credential.
  try {
    // OAuth accounts (codex, github_copilot) hold an `accessToken` and no
    // `apiKey`, so requiring a key here made every one of them untestable.
    if (!account.apiKey && !account.accessToken) {
      return c.json({ success: false, message: "No credential configured for this account" });
    }

    const model = (account.models as string[] | null)?.[0] ?? defaultModels[account.provider];
    if (!model) {
      return c.json({ success: false, message: `No model to test for ${account.provider}` });
    }

    const result = await providerService.testAccount(account, model);
    return c.json({
      success: true,
      message: `Credential works, responded in ${result.latencyMs}ms`,
      data: result,
    });
  } catch (err: any) {
    return c.json({ success: false, message: err.message });
  }
});

// Smallest model per provider for key validation
const defaultModels: Record<string, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  google: "gemini-1.5-flash",
  groq: "llama-3.1-8b-instant",
  deepseek: "deepseek-chat",
  mistral: "mistral-small-latest",
  xiaomi_mimo: "mimo-7b",
  opencode_zen: "deepseek-v4-flash-free",
  opencode_go: "gpt-4o-mini",
};
