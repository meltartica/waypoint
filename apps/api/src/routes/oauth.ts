import { Hono } from "hono";
import { z } from "zod";
import { oauthManager } from "@waypoint/adapters";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import {
  codexRedirectUri,
  loopbackStatus,
  startSignIn,
  takeResult,
} from "../services/codex-loopback.js";

export const oauthRoutes = new Hono();

/** Which flow each provider uses, so the UI can describe it before starting. */
oauthRoutes.get("/:provider/method", authMiddleware, (c) => {
  const provider = c.req.param("provider");
  if (provider === "github_copilot") {
    return c.json({ success: true, data: { flow: "device" } });
  }
  if (provider === "codex") {
    return c.json({ success: true, data: { flow: "credentials" } });
  }
  return c.json(
    { success: false, error: { code: "UNSUPPORTED", message: `No OAuth for ${provider}` } },
    400,
  );
});

// ─── GitHub Copilot: device flow ─────────────────────────────────────────────

/**
 * Starts the device flow. Returns the user code and URL to show the operator.
 * The device code is returned to the client rather than kept server-side: it is
 * a single-use grant that only completes after the operator approves it in the
 * browser, and polling is a stateless POST from the dialog.
 */
oauthRoutes.post("/github_copilot/device", authMiddleware, async (c) => {
  try {
    const grant = await oauthManager.startDeviceFlow("github_copilot");
    return c.json({ success: true, data: grant });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "DEVICE_FLOW_FAILED", message: err.message } },
      502,
    );
  }
});

const pollSchema = z.object({ deviceCode: z.string().min(1) });

/**
 * One poll of the device flow. Pending is a 200 with `status: "pending"` — it is
 * the normal state, not an error, so the dialog can keep polling without
 * treating a healthy flow as a failure.
 */
oauthRoutes.post("/github_copilot/poll", authMiddleware, async (c) => {
  const parsed = pollSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    const result = await oauthManager.pollDeviceFlow(parsed.data.deviceCode);
    if (result.status === "complete") {
      // Create the account here rather than making the client POST the tokens
      // back: a credential should not round-trip through the browser.
      const account = await prisma.account.create({
        data: {
          createdByUserId: c.get("userId") as string,
          provider: "github_copilot",
          nickname: result.tokens.email ?? "GitHub Copilot",
          email: result.tokens.email,
          accessToken: result.tokens.accessToken,
          refreshToken: result.tokens.refreshToken,
          tokenExpiresAt: result.tokens.copilotTokenExpiresAt ?? null,
          active: true,
        },
      });
      return c.json({
        success: true,
        data: { status: "complete", accountId: account.id, email: result.tokens.email },
      });
    }
    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "POLL_FAILED", message: err.message } },
      502,
    );
  }
});

// ─── OpenAI Codex: browser PKCE via the registered loopback callback ─────────

/**
 * Codex signs in through a browser, but **not** with a redirect this gateway can
 * choose: OpenAI's Codex OAuth client has exactly one registered callback,
 * `http://localhost:1455/auth/callback`. The authorize request is accepted for
 * any `redirect_uri`, which is misleading — the login only completes when the
 * browser reaches that registered address. So the gateway *becomes* that
 * address: `services/codex-loopback.ts` holds port 1455 open for the duration of
 * a sign-in and captures the code.
 *
 * A credential import is kept alongside it, because the loopback only works when
 * the browser and the gateway share a machine; on a remote deployment the
 * operator signs in with the CLI and imports `~/.codex/auth.json` instead. That
 * is also what OmniRoute falls back to, and what its manual-paste step is for.
 */

/** Starts a sign-in: brings the listener up and returns the URL to open. */
oauthRoutes.post("/codex/start-callback-server", authMiddleware, async (c) => {
  try {
    const result = await startSignIn(c.get("userId") as string);
    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "CALLBACK_SERVER_FAILED", message: err.message } },
      502,
    );
  }
});

/**
 * Polled by the dialog while the browser tab is open. Exchanges the captured
 * code and creates the account on the request that observes it, so the
 * credential is only ever handled server-side.
 */
oauthRoutes.post("/codex/poll-callback", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const result = takeResult(userId);

  if (result.status === "pending") {
    return c.json({ success: false, pending: true });
  }
  if (result.status === "error") {
    return c.json({ success: false, error: result.message });
  }

  try {
    const tokens = await oauthManager.exchangeCode(
      "codex",
      result.code,
      codexRedirectUri(),
      result.verifier,
    );
    const { email, accountId } = claimsFromIdToken(tokens.idToken ?? "");
    const account = await prisma.account.create({
      data: {
        createdByUserId: userId,
        provider: "codex",
        nickname: email ?? "OpenAI Codex",
        email,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? null,
        tokenExpiresAt: tokens.expiresIn
          ? Math.floor(Date.now() / 1000) + tokens.expiresIn
          : null,
        // Needed back as `chatgpt-account-id` on every inference call.
        orgId: accountId ?? null,
        active: true,
      },
    });
    return c.json({ success: true, data: { accountId: account.id, email } });
  } catch (err: any) {
    return c.json({ success: false, error: err.message });
  }
});

/** Diagnostics: is the listener up, and on what redirect URI. */
oauthRoutes.get("/codex/callback-status", authMiddleware, (c) =>
  c.json({ success: true, data: loopbackStatus() }),
);

// ─── OpenAI Codex: credential import (remote / fallback) ─────────────────────

/** Shape of `~/.codex/auth.json`, per the documented login cache. */
const authJsonSchema = z.object({
  // The CLI stopped writing `auth_mode`; accept it absent, and reject only an
  // explicit non-chatgpt value, which would not carry a ChatGPT token pair.
  auth_mode: z.string().nullish(),
  tokens: z
    .object({
      id_token: z.string().min(1),
      access_token: z.string().min(1),
      refresh_token: z.string().nullish(),
      account_id: z.string().nullish(),
    })
    .nullish(),
  // Present instead of `tokens` when the file holds an API-key login.
  OPENAI_API_KEY: z.string().nullish(),
  last_refresh: z.string().nullish(),
});

const importSchema = z.object({
  /** The raw file text, so the UI can support a paste without pre-parsing. */
  content: z.string().min(1).optional(),
  json: z.unknown().optional(),
  nickname: z.string().max(120).optional(),
});

/** Reads the email and account id out of an id_token so the account can be labelled. */
function claimsFromIdToken(idToken: string): { email?: string; accountId?: string } {
  const payload = idToken.split(".")[1];
  if (!payload) return {};
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = claims["https://api.openai.com/auth"];
    const accountId =
      auth && typeof auth === "object"
        ? ((auth as Record<string, unknown>).chatgpt_account_id as string | undefined)
        : undefined;
    return {
      email: typeof claims.email === "string" ? claims.email : undefined,
      accountId,
    };
  } catch {
    // A malformed token should not lose an otherwise valid account.
    return {};
  }
}

oauthRoutes.post("/codex/import", authMiddleware, async (c) => {
  const parsed = importSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  let candidate: unknown = parsed.data.json;
  if (candidate === undefined && parsed.data.content) {
    try {
      candidate = JSON.parse(parsed.data.content);
    } catch {
      return c.json(
        {
          success: false,
          error: {
            code: "INVALID_JSON",
            message:
              "That does not look like JSON. Paste the whole contents of ~/.codex/auth.json.",
          },
        },
        400,
      );
    }
  }

  const file = authJsonSchema.safeParse(candidate);
  if (!file.success) {
    return c.json(
      {
        success: false,
        error: {
          code: "INVALID_AUTH_FILE",
          message:
            "Expected the contents of ~/.codex/auth.json: an object with a `tokens` " +
            "block (id_token, access_token) or an OPENAI_API_KEY.",
        },
      },
      400,
    );
  }

  const { tokens, OPENAI_API_KEY: apiKey } = file.data;

  if (file.data.auth_mode && file.data.auth_mode !== "chatgpt") {
    return c.json(
      {
        success: false,
        error: {
          code: "WRONG_AUTH_MODE",
          message: `This file was written for auth_mode "${file.data.auth_mode}". Sign in with ChatGPT and re-export it.`,
        },
      },
      400,
    );
  }

  // An API-key login has no token pair, so the key itself is the credential.
  if (!tokens && apiKey) {
    const account = await prisma.account.create({
      data: {
        createdByUserId: c.get("userId") as string,
        provider: "codex",
        nickname: parsed.data.nickname ?? "OpenAI Codex (API key)",
        apiKey,
        active: true,
      },
    });
    return c.json({
      success: true,
      data: { accountId: account.id, mode: "api_key", message: "Imported an OpenAI API key." },
    });
  }

  if (!tokens) {
    return c.json(
      {
        success: false,
        error: {
          code: "NO_TOKENS",
          message: "That file has neither a `tokens` block nor an OPENAI_API_KEY.",
        },
      },
      400,
    );
  }

  const { email, accountId } = claimsFromIdToken(tokens.id_token);
  const account = await prisma.account.create({
    data: {
      createdByUserId: c.get("userId") as string,
      provider: "codex",
      nickname: parsed.data.nickname ?? email ?? "OpenAI Codex",
      email,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      // The id_token is the only place the ChatGPT account id appears, and the
      // inference endpoint needs it back as `chatgpt-account-id`.
      orgId: tokens.account_id ?? accountId ?? null,
      active: true,
    },
  });

  return c.json({
    success: true,
    data: {
      accountId: account.id,
      mode: "chatgpt",
      email,
      message: email ? `Imported the Codex session for ${email}.` : "Imported the Codex session.",
    },
  });
});

// ─── OAuth token renewal ──────────────────────────────────────────────────────

/**
 * Renew an OAuth token using the refresh token.
 * Supports Codex and GitHub Copilot, which store refreshTokens.
 */
const renewSchema = z.object({ accountId: z.string().min(1) });

oauthRoutes.post("/:provider/renew", authMiddleware, async (c) => {
  const provider = c.req.param("provider");
  const parsed = renewSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  // Only Codex and GitHub Copilot use OAuth with refresh tokens
  if (provider !== "codex" && provider !== "github_copilot") {
    return c.json(
      {
        success: false,
        error: { code: "UNSUPPORTED", message: `Token renewal not supported for ${provider}` },
      },
      400,
    );
  }

  try {
    const account = await prisma.account.findUnique({
      where: { id: parsed.data.accountId },
    });

    if (!account) {
      return c.json(
        { success: false, error: { code: "NOT_FOUND", message: "Account not found" } },
        404,
      );
    }

    if (account.provider !== provider) {
      return c.json(
        { success: false, error: { code: "PROVIDER_MISMATCH", message: "Account provider does not match" } },
        400,
      );
    }

    if (!account.refreshToken) {
      return c.json(
        {
          success: false,
          error: { code: "NO_REFRESH_TOKEN", message: "This account does not have a refresh token" },
        },
        400,
      );
    }

    const tokens = await oauthManager.refreshToken(
      provider,
      account.refreshToken,
      provider === "codex" ? codexRedirectUri() : null,
    );

    // Update the account with new tokens
    const updated = await prisma.account.update({
      where: { id: account.id },
      data: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? account.refreshToken,
        tokenExpiresAt:
          provider === "codex"
            ? tokens.expiresIn
              ? Math.floor(Date.now() / 1000) + tokens.expiresIn
              : null
            : tokens.copilotTokenExpiresAt ?? null,
      },
    });

    return c.json({
      success: true,
      data: {
        accountId: updated.id,
        tokenExpiresAt: updated.tokenExpiresAt,
        message: "Token renewed successfully",
      },
    });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "RENEWAL_FAILED", message: err.message } },
      502,
    );
  }
});
