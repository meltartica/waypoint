/**
 * "Sign in with your account": the device-flow endpoints for the providers that publish one.
 *
 * Split from `routes/oauth.ts` for the file budget, and it is a real seam: that file owns the
 * provider-specific credential flows (Copilot's GitHub device grant, Codex's PKCE loopback), while
 * this one is the SAME flow driven by a descriptor per provider (`services/provider-oauth.ts`).
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import {
  absoluteVerificationUri,
  bodyContentType,
  deviceRequestBody,
  flowFor,
  parseDeviceResponse,
  parseTokenResponse,
  parseWorkspaces,
  pollRequestBody,
  providerOAuthFlows,
  refreshAccountTokens,
  saveAccount,
} from "../services/provider-oauth.js";

export const accountOAuthRoutes = new Hono();

accountOAuthRoutes.use("*", authMiddleware);

/**
 * Which account sign-ins this deployment offers.
 *
 * The console asks once and renders a button per entry, so a flow whose configuration is missing
 * (OpenCode without `OPENCODE_OAUTH_*`) is simply not offered - never a button that cannot work.
 */
accountOAuthRoutes.get("/account-flows", (c) =>
  c.json({
    success: true,
    data: providerOAuthFlows().map((flow) => ({ provider: flow.provider, label: flow.label, flow: "device" })),
  }),
);

// ─── Provider accounts: device flow (Mistral, OpenCode) ──────────────────────

/**
 * Start a sign-in: ask the provider for a device code, hand back the code and the URL.
 *
 * Stateless, like Copilot's: the device code is a single-use grant that does nothing until the
 * operator approves it in a browser, so the poll is a plain POST carrying it back.
 */
accountOAuthRoutes.post("/:provider/account/start", authMiddleware, async (c) => {
  // `as string`: a preceding middleware makes Hono widen path params to `string | undefined`.
  const flow = flowFor(c.req.param("provider") as string);
  if (!flow) {
    return c.json(
      { success: false, error: { code: "UNSUPPORTED", message: "No account sign-in is configured for this provider." } },
      400,
    );
  }

  try {
    const response = await fetch(flow.deviceEndpoint, {
      method: "POST",
      headers: { "content-type": bodyContentType(flow), accept: "application/json" },
      body: deviceRequestBody(flow),
      signal: AbortSignal.timeout(15_000),
    });
    const grant = parseDeviceResponse(await response.json().catch(() => null));
    if (grant) {
      grant.verificationUri = absoluteVerificationUri(flow, grant.verificationUri);
      if (grant.verificationUriComplete) {
        grant.verificationUriComplete = absoluteVerificationUri(flow, grant.verificationUriComplete);
      }
    }
    if (!grant) {
      return c.json(
        {
          success: false,
          error: {
            code: "GRANT_REFUSED",
            message: `The provider refused the sign-in request (${response.status}).`,
          },
        },
        502,
      );
    }
    return c.json({ success: true, data: grant });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "GRANT_FAILED", message: err?.message ?? "The sign-in could not start." } },
      502,
    );
  }
});

/**
 * Poll for the answer. `pending` is the normal reply until the operator approves in the browser.
 *
 * On success the tokens are written to an account and only an id comes back - a token in a response
 * would be a credential in a browser's memory for no reason.
 */
accountOAuthRoutes.post("/:provider/account/poll", authMiddleware, async (c) => {
  // `as string`: a preceding middleware makes Hono widen path params to `string | undefined`.
  const flow = flowFor(c.req.param("provider") as string);
  if (!flow) {
    return c.json(
      { success: false, error: { code: "UNSUPPORTED", message: "No account sign-in is configured for this provider." } },
      400,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const deviceCode = typeof body?.deviceCode === "string" ? body.deviceCode : "";
  if (!deviceCode) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "A deviceCode is required." } },
      400,
    );
  }

  try {
    const response = await fetch(flow.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": bodyContentType(flow), accept: "application/json" },
      body: pollRequestBody(flow, deviceCode),
      signal: AbortSignal.timeout(15_000),
    });
    const tokens = parseTokenResponse(await response.json().catch(() => null));

    // `authorization_pending` / `slow_down` are progress, not failure - the operator has not
    // finished in the browser yet. Everything else with an error and no token is a refusal.
    if (tokens.error === "authorization_pending" || tokens.error === "slow_down") {
      return c.json({ success: true, data: { status: "pending" } });
    }
    if (tokens.error) {
      return c.json({ success: false, error: { code: "SIGN_IN_REFUSED", message: tokens.error } }, 400);
    }
    if (!tokens.idToken && !tokens.accessToken) {
      return c.json({ success: true, data: { status: "pending" } });
    }

    /*
     * The organization is not derivable from the token for Mistral (fetched from the
     * workspaces endpoint) or already returned as `org_id` by OpenCode's device grant.
     * A failure here is not a failed sign-in: a personal account has no organizations.
     */
    let organizationId = tokens.orgId ?? null;
    if (flow.workspacesUrl) {
      const idToken = tokens.idToken ?? tokens.accessToken;
      const workspaces = await fetch(flow.workspacesUrl, {
        headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
        .then((res) => res.json())
        .catch(() => null);
      organizationId = parseWorkspaces(workspaces).organizationId;
    }
    const saved = await saveAccount(flow, c.get("userId") as string, tokens);
    if (organizationId) {
      await prisma.account.update({ where: { id: saved.accountId }, data: { orgId: organizationId } });
    }
    return c.json({ success: true, data: { status: "complete", accountId: saved.accountId } });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "SIGN_IN_FAILED", message: err?.message ?? "The sign-in failed." } },
      502,
    );
  }
});

/**
 * Renew a signed-in account's token.
 *
 * Separate from `POST /oauth/:provider/renew`, which drives the adapters' own OAuth manager for
 * Codex and Copilot. This one is the flow's own refresh grant, so it works for any provider whose
 * descriptor names a token endpoint - and it is here rather than in `routes/oauth.ts` because that
 * file is allowlisted at its current length.
 */
accountOAuthRoutes.post("/:provider/account/renew", async (c) => {
  const flow = flowFor(c.req.param("provider") as string);
  if (!flow) {
    return c.json(
      { success: false, error: { code: "UNSUPPORTED", message: "No account sign-in is configured for this provider." } },
      400,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const accountId = typeof body?.accountId === "string" ? body.accountId : "";
  const account = accountId ? await prisma.account.findUnique({ where: { id: accountId } }) : null;
  if (!account || account.provider !== flow.provider) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Account not found" } }, 404);
  }
  if (!account.refreshToken) {
    return c.json(
      {
        success: false,
        error: { code: "NO_REFRESH_TOKEN", message: "This account has no refresh token; sign in again." },
      },
      400,
    );
  }

  const tokens = await refreshAccountTokens(flow, account.refreshToken);
  if (tokens.error || (!tokens.idToken && !tokens.accessToken)) {
    return c.json(
      {
        success: false,
        error: { code: "RENEWAL_FAILED", message: tokens.error ?? "The provider returned no token." },
      },
      400,
    );
  }

  const bearer = tokens.idToken ?? tokens.accessToken;
  const updated = await prisma.account.update({
    where: { id: account.id },
    data: {
      accessToken: bearer,
      refreshToken: tokens.refreshToken ?? account.refreshToken,
      tokenExpiresAt: tokens.expiresAt,
      ...(tokens.orgId ? { orgId: tokens.orgId } : {}),
    },
    select: { id: true, tokenExpiresAt: true },
  });

  return c.json({ success: true, data: updated });
});
