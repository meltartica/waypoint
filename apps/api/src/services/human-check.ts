/**
 * Which human check this instance asks for, resolved into everything needed to run it.
 *
 * The widget runs in the browser and returns an opaque token; only `captcha.ts` talks to the
 * verifier. This file answers the two questions around that: what the browser should render,
 * and why nothing is being asked when the chosen mode has no credentials.
 *
 * Which provider runs is the instance setting `auth.humanCheck`; the keys are env (see
 * `human-check-config.ts`). A mode whose keys are missing asks for NOTHING rather than
 * refusing every sign-in: a half-configured check that locks the page would strand the one
 * person who can finish configuring it, and the dashboard reports the misconfiguration
 * instead (`/auth/captcha` → `misconfigured: true`).
 *
 * `human-check-setting.ts` is a third file only to keep this one out of the registry's import
 * cycle: the registry needs the default, and this file reads the registry.
 */

import { logger } from "@waypoint/utils";
import {
  HUMAN_CHECK_OPTIONS,
  capCredentials,
  capLocalEndpoint,
  capRemoteEndpoint,
  turnstileCredentials,
  type HumanCheckMode,
} from "./human-check-config.js";
import { setting } from "./instance-settings.js";

export type HumanCheckProvider = "cap" | "turnstile";

export interface HumanCheckConfig {
  mode: Exclude<HumanCheckMode, "off">;
  provider: HumanCheckProvider;
  siteKey: string;
  /** The site's key secret (`sk-...` for Cap), never Cap's `ADMIN_KEY`. */
  secretKey: string;
  /** Where this process POSTs a solved token. The browser never calls it. */
  verifyUrl: string;
  /**
   * Cap: where the BROWSER loads the challenge from, site key already in the path - a
   * same-origin path for a local Cap, an absolute URL for a remote one. Turnstile: null,
   * because its script has one fixed address.
   */
  browserEndpoint: string | null;
  /** Cap: the directory the widget fetches its solver wasm from. Turnstile: null. */
  assetsBase: string | null;
}

export interface HumanCheckState {
  mode: HumanCheckMode;
  /** null when nothing is asked, or when the asked-for mode has no credentials. */
  config: HumanCheckConfig | null;
  /** Why the asked-for mode cannot run. Logged, never rendered: it names env variables. */
  problem: string | null;
}

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** The script that defines `window.turnstile`; fetched by the browser, not by this process. */
export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js";

/** The configured mode, or `off` for a stored value that is no longer one of the choices. */
export function humanCheckMode(): HumanCheckMode {
  const stored = setting("auth.humanCheck");
  const match = HUMAN_CHECK_OPTIONS.find((option) => option.value === stored);
  return match?.value ?? "off";
}

/**
 * Resolve a mode into everything needed to run it.
 *
 * Split from the reader so the whole matrix (three providers, missing keys, a remote host with
 * no URL) is testable without touching the settings snapshot or the environment of a running
 * process - the snapshot is seeded once at import, which makes it useless as a test input.
 */
export function resolveHumanCheck(mode: HumanCheckMode): HumanCheckState {
  if (mode === "off") return { mode, config: null, problem: null };

  if (mode === "turnstile") {
    const creds = turnstileCredentials();
    if (!creds) {
      return { mode, config: null, problem: "TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY must both be set." };
    }
    return {
      mode,
      config: {
        mode,
        provider: "turnstile",
        ...creds,
        verifyUrl: TURNSTILE_VERIFY_URL,
        browserEndpoint: null,
        assetsBase: null,
      },
      problem: null,
    };
  }

  const creds = capCredentials();
  if (!creds) {
    return { mode, config: null, problem: "CAP_SITE_KEY and CAP_SECRET_KEY must both be set." };
  }

  if (mode === "cap-remote") {
    const endpoint = capRemoteEndpoint();
    if (!endpoint) {
      return {
        mode,
        config: null,
        problem: "cap-remote needs CAP_REMOTE_URL, the base URL of the Cap instance the browser will use.",
      };
    }
    // One absolute base for both sides: a remote Cap is reached the same way by the browser
    // and by this container, and the site key is part of the path for the same reason as
    // below.
    return {
      mode,
      config: {
        mode,
        provider: "cap",
        ...creds,
        verifyUrl: `${endpoint}/${creds.siteKey}/siteverify`,
        browserEndpoint: `${endpoint}/${creds.siteKey}/`,
        assetsBase: `${endpoint}/assets/`,
      },
      problem: null,
    };
  }

  // cap-local: two different addresses for one server. The API uses the compose service name;
  // the browser goes through nginx's `/cap/` proxy so the whole page stays one origin.
  return {
    mode,
    config: {
      mode,
      provider: "cap",
      ...creds,
      verifyUrl: `${capLocalEndpoint()}/${creds.siteKey}/siteverify`,
      browserEndpoint: `/cap/${creds.siteKey}/`,
      assetsBase: "/cap/assets/",
    },
    problem: null,
  };
}

/**
 * The last problem logged, so a misconfiguration is reported once instead of on every page
 * load. `/auth/captcha` is public and unauthenticated; warning from inside it would let anyone
 * fill the log with one curl.
 */
let warnedProblem: string | null = null;

/** `resolveHumanCheck` for the configured mode, with one warning when it cannot run. */
export function humanCheckState(): HumanCheckState {
  const state = resolveHumanCheck(humanCheckMode());
  if (state.problem && state.problem !== warnedProblem) {
    logger.warn(`Human check (${state.mode}): ${state.problem} The form asks for nothing.`);
  }
  warnedProblem = state.problem;
  return state;
}

/**
 * Cap mounts siteverify at `/:siteKey/siteverify`, and the site key in the path must be the
 * one the token was minted for - it is also embedded as the token's first segment, so a
 * mismatch is answered 404 rather than verified against another key.
 */
export function siteverifyUrl(config: HumanCheckConfig): string {
  return config.verifyUrl;
}

/**
 * The three ways a human check can fail, as the HTTP body every router answers with.
 *
 * Lives here rather than in the login route because SSO needs the identical shape and the
 * identical wording. Two copies would drift, and a user who saw "Verify you are human, then
 * try again" on one button and something else on the other would reasonably conclude the two
 * buttons are gated differently.
 *
 * `captcha_required` and `captcha_failed` stay separate codes even though the client shows
 * one message for both: in a log, one is a client that never solved the widget and the other
 * is a token the verifier refused.
 */
export type CaptchaRejectionCode = "captcha_required" | "captcha_failed" | "captcha_unavailable";

export function captchaRejection(code: CaptchaRejectionCode) {
  return {
    success: false as const,
    error: {
      code: code.toUpperCase(),
      message:
        code === "captcha_unavailable"
          ? "The human verification service is not responding. Try again in a moment."
          : code === "captcha_required"
            ? // Same words as the widget's own label ("Verify you are human"), because the
              // client shows this string under that widget: a user reading both should see
              // one name for one thing. The action is deliberately not named - this route
              // answers both the password form and the SSO start, so any verb here would be
              // wrong for one of them.
              "Verify you are human, then try again."
            : "That verification did not pass. Solve it again and retry.",
    },
  };
}

/**
 * What `GET /auth/captcha` answers: which widget to render, and where it lives.
 *
 * The secret never appears here, only the site key and the addresses the browser needs. The
 * route keeps its historical path and error codes because every client already speaks them;
 * "captcha" is the wire's word for a human check that may now be Turnstile.
 *
 * `assetsBase` and `scriptUrl` are served from here rather than hardcoded in the bundle so
 * that pointing this instance at a Cap somewhere else, or a newer Turnstile script, needs no
 * rebuild.
 */
export interface HumanCheckBrowserConfig {
  enabled: boolean;
  /** null when nothing is asked, including when the chosen mode has no keys. */
  provider: HumanCheckProvider | null;
  siteKey: string | null;
  apiEndpoint: string | null;
  assetsBase: string | null;
  scriptUrl: string | null;
  /**
   * A mode was chosen whose keys are missing, so the form asks for nothing. The only signal
   * that a human check silently went away, which is why the login form renders it.
   */
  misconfigured: boolean;
}

export function humanCheckBrowserConfig(state: HumanCheckState = humanCheckState()): HumanCheckBrowserConfig {
  const config = state.config;
  if (!config) {
    return {
      enabled: false,
      provider: null,
      siteKey: null,
      apiEndpoint: null,
      assetsBase: null,
      scriptUrl: null,
      misconfigured: state.problem !== null,
    };
  }
  return {
    enabled: true,
    provider: config.provider,
    siteKey: config.siteKey,
    apiEndpoint: config.browserEndpoint,
    assetsBase: config.assetsBase,
    scriptUrl: config.provider === "turnstile" ? TURNSTILE_SCRIPT_URL : null,
    misconfigured: false,
  };
}
