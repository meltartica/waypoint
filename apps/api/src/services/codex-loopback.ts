import { createServer, type Server } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * The loopback callback server Codex sign-in requires.
 *
 * OpenAI's Codex OAuth client has exactly one registered redirect URI:
 * `http://localhost:1455/auth/callback`. A gateway cannot substitute its own
 * callback URL — the authorize request is *accepted* for any `redirect_uri`, but
 * the login only completes when the browser reaches that registered address. So
 * the gateway has to **be** that address: this module listens on port 1455 for
 * the duration of a sign-in, captures the authorization code, and hands it to
 * the poll endpoint that exchanges it.
 *
 * This mirrors how OmniRoute does it (`PKCE_CALLBACK_SERVER_PROVIDERS` in its
 * OAuthModal: "always port 1455 (registered in OAuth app)") and how the Codex
 * CLI itself works ("Codex's local callback server (default localhost:1455)").
 *
 * The listener is started on demand and shut down when idle, so the port is not
 * held open between sign-ins — an always-on 1455 would collide with a real
 * `codex login` running on the same machine.
 */

/** Registered with OpenAI; do not change. */
export const CODEX_CALLBACK_PATH = "/auth/callback";
export const CODEX_CALLBACK_PORT = Number(process.env.CODEX_LOOPBACK_PORT ?? 1455);

/**
 * Bind address. `0.0.0.0` by default because the API usually runs in a
 * container: the browser reaches `localhost:1455` on the **host**, which only
 * arrives if the process listens on all interfaces and the port is published.
 */
const CODEX_CALLBACK_HOST = process.env.CODEX_LOOPBACK_HOST ?? "0.0.0.0";

export function codexRedirectUri(): string {
  const override = process.env.CODEX_OAUTH_REDIRECT_URI;
  if (override) return override;
  return `http://localhost:${CODEX_CALLBACK_PORT}${CODEX_CALLBACK_PATH}`;
}

interface PendingSignIn {
  verifier: string;
  userId: string;
  createdAt: number;
  /** Set once the browser reaches the callback. */
  code?: string;
  error?: string;
}

export interface StartResult {
  authUrl: string;
  redirectUri: string;
  state: string;
}

export interface PollResult {
  status: "pending" | "complete" | "error";
  message?: string;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
/** How long to keep the port open after the last sign-in starts. */
const IDLE_SHUTDOWN_MS = 15 * 60 * 1000;

const pending = new Map<string, PendingSignIn>();
let server: Server | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function prune() {
  const cutoff = Date.now() - PENDING_TTL_MS;
  for (const [state, entry] of pending) {
    if (entry.createdAt < cutoff) pending.delete(state);
  }
}

/** The page the browser lands on — it has to say something useful. */
function resultPage(ok: boolean, title: string, message: string): string {
  const color = ok ? "#10b981" : "#ef4444";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#09090b;color:#fafafa;font:14px/1.5 system-ui,sans-serif}
  .card{max-width:26rem;padding:2rem;text-align:center}
  h1{margin:0 0 .5rem;font-size:1.05rem;font-weight:600}
  p{margin:0;color:#a1a1aa}
  .dot{width:.6rem;height:.6rem;border-radius:9999px;background:${color};
       display:inline-block;margin-right:.5rem}
</style></head>
<body><div class="card">
  <h1><span class="dot"></span>${title}</h1>
  <p>${message}</p>
</div></body></html>`;
}

/**
 * Handles the browser's arrival. Never throws: a failure here has to reach the
 * operator as a page, because the poll endpoint only reports what was stored.
 */
function handleRequest(url: URL, res: import("node:http").ServerResponse) {
  const respond = (status: number, html: string) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  };

  if (url.pathname !== CODEX_CALLBACK_PATH) {
    respond(404, resultPage(false, "Nothing here", "This server only handles the Codex sign-in callback."));
    return;
  }

  const state = url.searchParams.get("state");
  if (!state) {
    respond(400, resultPage(false, "Sign-in failed", "The callback carried no state."));
    return;
  }

  const entry = pending.get(state);
  if (!entry) {
    respond(
      400,
      resultPage(
        false,
        "Sign-in expired",
        "This sign-in is unknown or took longer than 10 minutes. Start again from the dashboard.",
      ),
    );
    return;
  }

  const error = url.searchParams.get("error");
  if (error) {
    entry.error = url.searchParams.get("error_description") ?? error;
    respond(400, resultPage(false, "Authorization failed", entry.error));
    return;
  }

  const code = url.searchParams.get("code");
  if (!code) {
    respond(400, resultPage(false, "Sign-in failed", "The callback carried no authorization code."));
    return;
  }

  entry.code = code;
  respond(
    200,
    resultPage(true, "Connected", "OpenAI Codex is linked. You can close this tab and return to Waypoint."),
  );
}

function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stopLoopbackServer(), IDLE_SHUTDOWN_MS);
  // Do not hold the process open just for this timer.
  idleTimer.unref?.();
}

/** Starts the listener if it is not already up. Idempotent. */
export async function ensureLoopbackServer(): Promise<void> {
  if (server) {
    scheduleIdleShutdown();
    return;
  }

  server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${CODEX_CALLBACK_PORT}`);
      handleRequest(url, res);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("callback error");
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server?.removeListener("listening", onListening);
      server = null;
      // EADDRINUSE is the interesting case and deserves a specific message: the
      // Codex CLI (or a stale run) is holding the port, and the fix is to close
      // it rather than to retry.
      reject(
        err.code === "EADDRINUSE"
          ? new Error(
              `Port ${CODEX_CALLBACK_PORT} is already in use, most likely by a \`codex login\` ` +
                `already running on this machine. Close it and try again.`,
            )
          : err,
      );
    };
    const onListening = () => {
      server?.removeListener("error", onError);
      resolve();
    };
    server!.once("error", onError);
    server!.once("listening", onListening);
    server!.listen(CODEX_CALLBACK_PORT, CODEX_CALLBACK_HOST);
  });

  scheduleIdleShutdown();
}

/** Closes the listener. Safe to call when it is not running. */
export function stopLoopbackServer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (!server) return;
  const closing = server;
  server = null;
  closing.close();
}

/** Whether the listener is currently bound — surfaced for diagnostics. */
export function loopbackStatus(): { listening: boolean; port: number; redirectUri: string } {
  return {
    listening: server?.listening ?? false,
    port: server ? ((server.address() as AddressInfo | null)?.port ?? CODEX_CALLBACK_PORT) : CODEX_CALLBACK_PORT,
    redirectUri: codexRedirectUri(),
  };
}

function base64url(input: Buffer): string {
  return input.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const CLIENT_ID = process.env.CODEX_OAUTH_CLIENT_ID ?? "app_EMoamEEZ73f0CkXaXp7hrann";
const SCOPE = "openid profile email offline_access";

/** Registers a sign-in and returns the URL to open in the browser. */
export async function startSignIn(userId: string): Promise<StartResult> {
  await ensureLoopbackServer();
  prune();

  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(16));
  const redirectUri = codexRedirectUri();

  pending.set(state, { verifier, userId, createdAt: Date.now() });

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    id_token_add_organizations: "true",
  });

  return { authUrl: `${AUTHORIZE_URL}?${params}`, redirectUri, state };
}

/**
 * Reports (and consumes) the outcome for one user's outstanding sign-in.
 *
 * The code is returned rather than exchanged here so the caller can create the
 * account with a normal authenticated request.
 */
export function takeResult(userId: string): { status: "pending" } | { status: "complete"; code: string; verifier: string } | { status: "error"; message: string; verifier: string } {
  prune();

  // Newest first: a user retrying should not be stuck behind an abandoned state.
  const entries = [...pending.entries()]
    .filter(([, entry]) => entry.userId === userId)
    .sort((a, b) => b[1].createdAt - a[1].createdAt);

  if (entries.length === 0) {
    return { status: "pending" };
  }

  const [state, entry] = entries[0];

  if (entry.error) {
    pending.delete(state);
    return { status: "error", message: entry.error, verifier: entry.verifier };
  }
  if (entry.code) {
    pending.delete(state);
    return { status: "complete", code: entry.code, verifier: entry.verifier };
  }
  return { status: "pending" };
}
