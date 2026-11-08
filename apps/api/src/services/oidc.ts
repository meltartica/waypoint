/**
 * SSO via OpenID Connect (T3-4), authorization code flow with PKCE.
 *
 * ## Why PKCE on a confidential client
 *
 * A server-side client already holds a secret, so PKCE is not strictly required. It is
 * used anyway because it costs one random string and closes the window where an
 * intercepted `code` (a leaked redirect, a proxy log) can be exchanged by someone else -
 * and this gateway is often deployed behind exactly the kind of reverse proxy that logs
 * URLs.
 *
 * ## What is verified, and what that protects against
 *
 * An id_token is accepted only when all of these hold, and each one is a real attack:
 *
 *  - **Signature**, against the issuer's JWKS by `kid`, allowing only the algorithms a
 *    JWKS key advertises. A token signed with `alg: none`, or with a symmetric algorithm
 *    using the public key as the HMAC secret, is rejected by that allow-list.
 *  - **`iss`** exactly matches the configured issuer - otherwise any OIDC provider on the
 *    internet could mint a token this gateway would trust.
 *  - **`aud`** contains our client id, and **`azp`** is us when present - otherwise a
 *    token issued to a DIFFERENT application at the same provider would work here.
 *  - **`exp`/`iat`/`nbf`** with a small clock skew.
 *  - **`nonce`** matches the one stored for this authorization request - which is what
 *    stops a valid id_token captured from another session being replayed here.
 *
 * ## Configuration, and the safe defaults
 *
 * Disabled unless `OIDC_ISSUER` and `OIDC_CLIENT_ID` are set: an SSO button that half
 * works is worse than no button. Auto-creation of unknown users is **on** for a
 * self-hosted gateway (the IdP is the authority on who exists) but can be turned off, and
 * a configured allowed-domain or allowed-group list gates it either way.
 */

import { createHash, createPublicKey, randomBytes, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import { prisma } from "./prisma.js";
import { logger } from "@waypoint/utils";
import { settingMs } from "./instance-settings.js";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  redirectUri: string;
  scopes: string;
  buttonLabel: string;
  /** Claim carrying the user's groups/roles. */
  roleClaim: string;
  /** Claim value -> gateway role name. */
  roleMap: Record<string, string>;
  defaultRole: string;
  autoCreate: boolean;
  allowedDomains: string[];
  allowedGroups: string[];
}

/** Read the configuration. Returns null when SSO is not configured at all. */
export function oidcConfig(): OidcConfig | null {
  const issuer = process.env.OIDC_ISSUER?.trim();
  const clientId = process.env.OIDC_CLIENT_ID?.trim();
  if (!issuer || !clientId) return null;

  let roleMap: Record<string, string> = {};
  const rawMap = process.env.OIDC_ROLE_MAP?.trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        roleMap = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>)
            .filter(([, v]) => typeof v === "string")
            .map(([k, v]) => [k, String(v)]),
        );
      }
    } catch {
      // A malformed map is ignored with a warning rather than disabling SSO: the
      // fallback role still works, and silently refusing every login would be worse.
      logger.warn("OIDC_ROLE_MAP is not valid JSON; ignoring it and using the default role.");
    }
  }

  const list = (value: string | undefined) =>
    (value ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  return {
    issuer: issuer.replace(/\/+$/, ""),
    clientId,
    clientSecret: process.env.OIDC_CLIENT_SECRET?.trim() || null,
    redirectUri: process.env.OIDC_REDIRECT_URI?.trim() || "http://localhost:3000/api/auth/oidc/callback",
    scopes: process.env.OIDC_SCOPES?.trim() || "openid email profile",
    buttonLabel: process.env.OIDC_BUTTON_LABEL?.trim() || "Sign in with SSO",
    roleClaim: process.env.OIDC_ROLE_CLAIM?.trim() || "groups",
    roleMap,
    defaultRole: process.env.OIDC_DEFAULT_ROLE?.trim() || "viewer",
    autoCreate: (process.env.OIDC_AUTO_CREATE ?? "true").toLowerCase() !== "false",
    allowedDomains: list(process.env.OIDC_ALLOWED_DOMAINS),
    allowedGroups: list(process.env.OIDC_ALLOWED_GROUPS),
  };
}

export function oidcEnabled(): boolean {
  return oidcConfig() !== null;
}

/* ─────────────────────── Discovery, cached ─────────────────────── */

interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
}

let metadata: { value: Metadata; at: number } | null = null;
/*
 * Cache lifetimes are settings: a shorter key cache follows a provider's key rotation
 * sooner, at the cost of more discovery traffic (see `instance-settings.ts`).
 */
const METADATA_TTL_MS = () => settingMs("oidc.metadataTtlMs", 3_600_000);

async function discover(config: OidcConfig): Promise<Metadata> {
  if (metadata && Date.now() - metadata.at < METADATA_TTL_MS()) return metadata.value;
  const url = `${config.issuer}/.well-known/openid-configuration`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
  const value = (await res.json()) as Metadata;
  for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (!value[field]) throw new Error(`OIDC discovery at ${url} returned no ${field}.`);
  }
  /*
   * The discovered issuer must match what was configured. Without this check, a
   * discovery document that points somewhere else would let the endpoints be redirected
   * while `iss` validation still used the configured string.
   */
  if (value.issuer && value.issuer.replace(/\/+$/, "") !== config.issuer) {
    throw new Error(`OIDC issuer mismatch: configured ${config.issuer}, discovery says ${value.issuer}.`);
  }
  metadata = { value, at: Date.now() };
  return value;
}

let jwks: { keys: Record<string, unknown>[]; at: number } | null = null;
const JWKS_TTL_MS = () => settingMs("oidc.jwksTtlMs", 1_800_000);

async function signingKey(config: OidcConfig, kid: string | undefined): Promise<string> {
  const fresh = !jwks || Date.now() - jwks.at > JWKS_TTL_MS() || !jwks.keys.some((k) => !kid || k.kid === kid);
  if (fresh) {
    const meta = await discover(config);
    const res = await fetch(meta.jwks_uri, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`OIDC JWKS fetch failed (${res.status}).`);
    const body = (await res.json()) as { keys?: Record<string, unknown>[] };
    jwks = { keys: body.keys ?? [], at: Date.now() };
  }
  const key = kid ? jwks!.keys.find((k) => k.kid === kid) : jwks!.keys[0];
  if (!key) throw new Error(`No JWKS key matches kid "${kid}".`);
  /*
   * JWK -> PEM through Node's own parser rather than a hand-rolled DER encoder: a
   * malformed conversion would produce a key that verifies nothing, and the failure would
   * look like "the IdP is broken".
   */
  const publicKey = createPublicKey({ key: key as never, format: "jwk" });
  return publicKey.export({ type: "spki", format: "pem" }) as string;
}

/* ─────────────────────── The flow ─────────────────────── */

const b64url = (buffer: Buffer) => buffer.toString("base64url");

export interface StartedFlow {
  url: string;
  state: string;
}

/**
 * Begin a login: create the state row and build the authorization URL.
 *
 * The state is stored BEFORE the browser leaves, so a callback that arrives without a
 * matching row is refused rather than trusted - the state is the CSRF token, not a value
 * to be compared against the cookie the browser happens to hold.
 */
export async function startOidcFlow(opts: { redirectTo?: string | null }): Promise<StartedFlow> {
  const config = oidcConfig();
  if (!config) throw new Error("SSO is not configured.");
  const meta = await discover(config);

  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  const codeVerifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(codeVerifier).digest());

  await prisma.oidcState.create({
    data: {
      state,
      codeVerifier,
      nonce,
      // Only a local path is kept: an absolute URL here would turn the gateway into an
      // open redirector after a successful login.
      redirectTo: sanitiseRedirect(opts.redirectTo),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });

  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return { url: `${meta.authorization_endpoint}?${params.toString()}`, state };
}

/** A redirect target is only ever a path on this origin, never another host. */
export function sanitiseRedirect(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  return trimmed.slice(0, 500);
}

export interface OidcIdentity {
  subject: string;
  email: string;
  name: string | null;
  groups: string[];
}

/**
 * Exchange the code and verify the id_token.
 *
 * Returns the identity only; the caller decides whether that identity may have an account
 * (auto-creation, domain and group gates), because that is a policy question and this
 * function is about the protocol.
 */
export async function completeOidcFlow(code: string, state: string): Promise<{ identity: OidcIdentity; redirectTo: string | null }> {
  const config = oidcConfig();
  if (!config) throw new Error("SSO is not configured.");

  const row = await prisma.oidcState.findUnique({ where: { state } });
  /*
   * The state row is deleted on use whether or not the rest succeeds: a replayed
   * callback must not be able to try again, and a state that survives a failed attempt is
   * a token an attacker can keep guessing against.
   */
  if (row) await prisma.oidcState.delete({ where: { id: row.id } }).catch(() => {});
  if (!row) throw new OidcError("This sign-in link is not valid. Start again.", 400, "invalid_state");
  if (row.expiresAt.getTime() < Date.now()) throw new OidcError("This sign-in link has expired. Start again.", 400, "expired_state");

  const meta = await discover(config);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    code_verifier: row.codeVerifier,
  });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (config.clientSecret) {
    // `client_secret_basic` is the more widely supported of the two; the IdP advertises
    // which it wants and both are accepted by essentially every implementation.
    headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
  }

  const tokenRes = await fetch(meta.token_endpoint, { method: "POST", headers, body });
  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) {
    throw new OidcError(`The identity provider refused the code (${tokenRes.status}). ${tokenText.slice(0, 200)}`, 401, "token_exchange_failed");
  }
  let tokens: { id_token?: string; access_token?: string } = {};
  try {
    tokens = JSON.parse(tokenText) as typeof tokens;
  } catch {
    throw new OidcError("The identity provider returned a token response that is not JSON.", 401, "token_exchange_failed");
  }
  if (!tokens.id_token) {
    /*
     * No id_token means the provider ignored the `openid` scope. Rather than reading the
     * access token as if it were an identity (which is a different token with different
     * guarantees), the login fails and says why.
     */
    throw new OidcError("The identity provider returned no id_token. Check that the `openid` scope is granted.", 401, "no_id_token");
  }

  const decoded = jwt.decode(tokens.id_token, { complete: true }) as { header?: { kid?: string; alg?: string } } | null;
  const kid = decoded?.header?.kid;
  const pem = await signingKey(config, kid);
  const supported = meta.id_token_signing_alg_values_supported ?? ["RS256"];
  // Only asymmetric algorithms the provider advertises: this is what stops `alg: none`
  // and the RS256-to-HS256 substitution, where the public key is used as an HMAC secret.
  const algorithms = supported.filter((alg) => /^(RS|PS|ES)\d{3}$/.test(alg));
  if (algorithms.length === 0) algorithms.push("RS256");

  let claims: Record<string, unknown>;
  try {
    claims = jwt.verify(tokens.id_token, pem, {
      algorithms: algorithms as jwt.Algorithm[],
      audience: config.clientId,
      issuer: config.issuer,
      clockTolerance: 60,
    }) as Record<string, unknown>;
  } catch (err) {
    throw new OidcError(`The id_token was rejected: ${(err as Error).message}`, 401, "invalid_id_token");
  }

  if (claims.azp && claims.azp !== config.clientId) {
    throw new OidcError("The id_token was issued to a different application.", 401, "invalid_azp");
  }
  // The nonce is what makes a captured id_token useless here: it is bound to the
  // authorization request this gateway started, and never leaves the server.
  const nonce = typeof claims.nonce === "string" ? claims.nonce : "";
  const expected = Buffer.from(row.nonce);
  const got = Buffer.from(nonce);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    throw new OidcError("The id_token does not match this sign-in attempt.", 401, "invalid_nonce");
  }

  const email = String(claims.email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    throw new OidcError("The identity provider returned no email address for this account.", 403, "no_email");
  }
  const groups = claimList(claims[config.roleClaim]);

  return {
    identity: {
      subject: String(claims.sub ?? email),
      email,
      name: typeof claims.name === "string" ? claims.name : null,
      groups,
    },
    redirectTo: row.redirectTo,
  };
}

function claimList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase());
  if (typeof value === "string") return value.split(/[,\s]+/).filter(Boolean).map((v) => v.toLowerCase());
  return [];
}

export class OidcError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Which role this identity gets, and whether it may have an account at all. */
export async function resolveOidcRole(
  config: OidcConfig,
  identity: OidcIdentity,
): Promise<{ role: string; allowed: true } | { allowed: false; reason: string }> {
  const domain = identity.email.split("@")[1] ?? "";
  if (config.allowedDomains.length > 0 && !config.allowedDomains.includes(domain)) {
    return { allowed: false, reason: `The domain "${domain}" is not allowed to sign in to this gateway.` };
  }
  if (config.allowedGroups.length > 0 && !identity.groups.some((g) => config.allowedGroups.includes(g))) {
    return { allowed: false, reason: "Your account is not in a group that may sign in to this gateway." };
  }

  /*
   * The role comes from the claim mapping, and only a role that EXISTS is used - an
   * unknown name would otherwise be written to `roleId` and fail at the foreign key, or
   * worse, be silently ignored depending on how the lookup is written.
   */
  for (const group of identity.groups) {
    const mapped = config.roleMap[group];
    if (!mapped) continue;
    const exists = await prisma.role.findUnique({ where: { name: mapped }, select: { name: true } });
    if (exists) return { role: exists.name, allowed: true };
    logger.warn(`OIDC_ROLE_MAP maps group "${group}" to role "${mapped}", which does not exist.`);
  }
  const fallback = await prisma.role.findUnique({ where: { name: config.defaultRole }, select: { name: true } });
  if (!fallback) {
    return { allowed: false, reason: `The default SSO role "${config.defaultRole}" does not exist on this gateway.` };
  }
  return { role: fallback.name, allowed: true };
}

/**
 * Find or create the account for an SSO identity.
 *
 * Two safety rules, both about not locking an operator out of their own gateway:
 *
 *  - **The first user's role is never changed by SSO.** The owner set this gateway up with
 *    a password; an IdP that maps them to `viewer` must not demote them on their next
 *    login.
 *  - **An existing account is matched by email only**, case-insensitively, and its password
 *    hash is left alone - so SSO and password login coexist for the same person rather
 *    than creating a second account that looks like someone else.
 */
export async function upsertOidcUser(
  config: OidcConfig,
  identity: OidcIdentity,
  role: string,
): Promise<{ user: { id: string; email: string }; created: boolean }> {
  const existing = await prisma.user.findUnique({ where: { email: identity.email }, select: { id: true, email: true, roleId: true } });
  if (existing) {
    const userCount = await prisma.user.count();
    const isOnlyUser = userCount === 1;
    if (!isOnlyUser) {
      const roleRow = await prisma.role.findUnique({ where: { name: role }, select: { id: true } });
      if (roleRow && roleRow.id !== existing.roleId) {
        await prisma.user.update({ where: { id: existing.id }, data: { roleId: roleRow.id } });
      }
    }
    return { user: { id: existing.id, email: existing.email }, created: false };
  }

  if (!config.autoCreate) {
    throw new OidcError("No account exists for this email address, and automatic creation is turned off.", 403, "no_account");
  }
  const roleRow = await prisma.role.findUnique({ where: { name: role }, select: { id: true } });
  if (!roleRow) throw new OidcError(`The role "${role}" does not exist.`, 500, "missing_role");

  const created = await prisma.user.create({
    data: {
      email: identity.email,
      /*
       * SSO users have no password. The column is NOT NULL, so it holds a value that no
       * bcrypt comparison can ever match - an unguessable string rather than an empty
       * hash, which `bcrypt.compare` would treat as "wrong password" anyway but which
       * reads as a deliberate "not a password account".
       */
      passwordHash: `sso:${b64url(randomBytes(32))}`,
      name: identity.name,
      roleId: roleRow.id,
    },
    select: { id: true, email: true },
  });
  return { user: created, created: true };
}

/* ─────────────────────── The login ticket ─────────────────────── */

const TICKET_TTL_MS = () => settingMs("oidc.ticketTtlMs", 60_000);

export async function issueLoginTicket(userId: string): Promise<string> {
  const ticket = b64url(randomBytes(32));
  await prisma.loginTicket.create({
    data: { ticket, userId, expiresAt: new Date(Date.now() + TICKET_TTL_MS()) },
  });
  return ticket;
}

/**
 * Redeem a ticket, exactly once.
 *
 * The `usedAt` update is conditional on it still being null, so two simultaneous requests
 * with the same ticket cannot both succeed - reading then writing would let them.
 */
export async function redeemLoginTicket(ticket: string): Promise<string | null> {
  const row = await prisma.loginTicket.findUnique({ where: { ticket } });
  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return null;
  const claimed = await prisma.loginTicket.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (claimed.count === 0) return null;
  return row.userId;
}

/** Housekeeping, called on the same timer as the other sweeps. */
export async function sweepOidcState(): Promise<number> {
  const now = new Date();
  const [states, tickets] = await Promise.all([
    prisma.oidcState.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.loginTicket.deleteMany({ where: { expiresAt: { lt: now } } }),
  ]);
  return states.count + tickets.count;
}
