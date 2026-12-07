/*
 * The human check: what a verifier's answer means, and what the form is told to render.
 *
 * Two answers need opposite responses, and confusing them is how a captcha becomes a lockout.
 * `invalid` is the user's problem - solve the widget again. `unavailable` is the instance's,
 * and telling the user to solve it again would be a loop they cannot escape, because the thing
 * that mints tokens is the thing that is down.
 *
 * Cap's mapping was written from Cap's own source rather than from the docs, because the
 * status codes carry the meaning: 400 for a malformed token, 403 for an expired one, 404 for
 * one it has never seen or has already spent. All three are one fact to this caller.
 *
 * Turnstile inverts that: it answers 200 for everything, so the status carries almost nothing
 * and `error-codes` carries the meaning instead. That is why the two interpreters are separate
 * functions rather than one with a flag.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { captchaGate, humanCheckGate, interpretSiteverify, interpretTurnstile } = await import(
  "../src/services/captcha.js"
);
const { humanCheckBrowserConfig, resolveHumanCheck, siteverifyUrl } = await import(
  "../src/services/human-check.js"
);

describe("Cap siteverify outcomes", () => {
  test("200 with success true is the only way to pass", () => {
    expect(interpretSiteverify(200, { success: true })).toBe("ok");
  });

  test("a 200 this client cannot read is an outage, not a refusal", () => {
    // Cap answers 200 only to mean yes, and every refusal carries a 4xx. So a 200 without
    // `success: true` is not Cap refusing a token - it is something else answering in
    // Cap's place (a proxy page, a changed shape, a truncated body). Calling that
    // `invalid` would tell the user to solve the widget again, which is the one action
    // guaranteed to keep failing, and would hide an infrastructure fault behind a message
    // about their browser.
    expect(interpretSiteverify(200, { success: false })).toBe("unavailable");
    expect(interpretSiteverify(200, {})).toBe("unavailable");
    expect(interpretSiteverify(200, null)).toBe("unavailable");
    expect(interpretSiteverify(200, "ok")).toBe("unavailable");
  });

  test("every 4xx is a spent, expired or malformed token", () => {
    // 400 malformed, 403 expired, 404 unknown or already spent - Cap distinguishes them
    // for its own logs, but from here they are the same fact.
    expect(interpretSiteverify(400, null)).toBe("invalid");
    expect(interpretSiteverify(403, null)).toBe("invalid");
    expect(interpretSiteverify(404, null)).toBe("invalid");
    expect(interpretSiteverify(429, null)).toBe("invalid");
  });

  test("a 5xx or anything else is Cap failing to answer, so it fails closed", () => {
    expect(interpretSiteverify(500, null)).toBe("unavailable");
    expect(interpretSiteverify(502, { success: false })).toBe("unavailable");
    expect(interpretSiteverify(0, null)).toBe("unavailable");
  });
});

describe("Turnstile siteverify outcomes", () => {
  test("success true passes, and a 200 without it is the user's problem", () => {
    expect(interpretTurnstile(200, { success: true })).toBe("ok");
    expect(interpretTurnstile(200, { success: false, "error-codes": ["invalid-input-response"] })).toBe("invalid");
    // A token is single use; the second attempt at the same one is this code.
    expect(interpretTurnstile(200, { success: false, "error-codes": ["timeout-or-duplicate"] })).toBe("invalid");
    // A code this client has never seen is still a refusal, not an outage: a fresh token may
    // be accepted, and "solve it again" is the only useful advice either way.
    expect(interpretTurnstile(200, { success: false, "error-codes": ["something-new"] })).toBe("invalid");
  });

  test("a code that describes OUR secret is an outage, not a refusal", () => {
    // Cloudflare rejected the secret, or failed internally. Telling the user to solve the
    // widget again is advice that cannot work, from a server holding a bad key.
    for (const code of ["internal-error", "invalid-input-secret", "missing-input-secret"]) {
      expect(interpretTurnstile(200, { success: false, "error-codes": [code] })).toBe("unavailable");
    }
  });

  test("a non-200 is the request or Cloudflare failing, never a verdict on the token", () => {
    // Turnstile says everything it means with 200, so anything else did not reach it.
    expect(interpretTurnstile(500, { success: true })).toBe("unavailable");
    expect(interpretTurnstile(0, null)).toBe("unavailable");
    expect(interpretTurnstile(200, "not json")).toBe("unavailable");
  });
});

describe("resolving a mode", () => {
  const clear = () => {
    delete process.env.CAP_SITE_KEY;
    delete process.env.CAP_SECRET_KEY;
    delete process.env.CAP_REMOTE_URL;
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
  };

  test("off asks for nothing and is not a misconfiguration", () => {
    clear();
    expect(resolveHumanCheck("off")).toEqual({ mode: "off", config: null, problem: null });
    expect(humanCheckBrowserConfig(resolveHumanCheck("off"))).toEqual({
      enabled: false,
      provider: null,
      siteKey: null,
      apiEndpoint: null,
      assetsBase: null,
      scriptUrl: null,
      misconfigured: false,
    });
  });

  test("a chosen mode with no keys asks for nothing and SAYS SO", () => {
    // The whole point of the flag: a half-configured instance silently loses its human check,
    // and the login form has no other way to tell the operator.
    clear();
    const state = resolveHumanCheck("turnstile");
    expect(state.config).toBeNull();
    expect(state.problem).toContain("TURNSTILE_SITE_KEY");
    expect(humanCheckBrowserConfig(state).misconfigured).toBe(true);
  });

  test("cap-remote without a URL is a misconfiguration, not a local Cap", () => {
    // Falling back to the local endpoint would point the browser at an origin that has no
    // Cap, which renders a widget that never solves.
    clear();
    process.env.CAP_SITE_KEY = "abc123";
    process.env.CAP_SECRET_KEY = "sk-x";
    const state = resolveHumanCheck("cap-remote");
    expect(state.config).toBeNull();
    expect(state.problem).toContain("CAP_REMOTE_URL");
    clear();
  });

  test("cap-local uses the service name for the API and a same-origin path for the browser", () => {
    clear();
    process.env.CAP_SITE_KEY = "abc123";
    process.env.CAP_SECRET_KEY = "sk-x";
    const { config } = resolveHumanCheck("cap-local");
    // The site key is in the path because Cap mounts `/:siteKey/siteverify`; a bare
    // `/siteverify` answers 404, which reads as "every captcha fails".
    expect(siteverifyUrl(config!)).toBe("http://cap:3000/abc123/siteverify");
    expect(config!.browserEndpoint).toBe("/cap/abc123/");
    expect(config!.assetsBase).toBe("/cap/assets/");
    clear();
  });

  test("cap-remote points both sides at the configured origin, and serves its own wasm", () => {
    clear();
    process.env.CAP_SITE_KEY = "abc123";
    process.env.CAP_SECRET_KEY = "sk-x";
    process.env.CAP_REMOTE_URL = "https://cap.example.com/";
    const { config } = resolveHumanCheck("cap-remote");
    expect(siteverifyUrl(config!)).toBe("https://cap.example.com/abc123/siteverify");
    expect(config!.browserEndpoint).toBe("https://cap.example.com/abc123/");
    // This origin has no `/cap/` proxy to a remote Cap, so the wasm has to come from there.
    expect(config!.assetsBase).toBe("https://cap.example.com/assets/");
    clear();
  });

  test("turnstile publishes a script url and no paths", () => {
    clear();
    process.env.TURNSTILE_SITE_KEY = "0x4AAA";
    process.env.TURNSTILE_SECRET_KEY = "0x4BBB";
    const browser = humanCheckBrowserConfig(resolveHumanCheck("turnstile"));
    expect(browser).toMatchObject({ enabled: true, provider: "turnstile", siteKey: "0x4AAA", misconfigured: false });
    // Null, not a path: the widget builds nothing, Cloudflare serves the challenge.
    expect(browser.apiEndpoint).toBeNull();
    expect(browser.assetsBase).toBeNull();
    expect(browser.scriptUrl).toContain("challenges.cloudflare.com/turnstile");
    clear();
  });
});

describe("the gate", () => {
  test("is a no-op when no human check is configured", async () => {
    // The whole switch is the two env vars, and this is the branch that keeps an instance
    // without a check working. If a gate ever demanded a token unconditionally, every login
    // on every default install would answer 400 - so the no-op is asserted, not assumed.
    delete process.env.CAP_SITE_KEY;
    delete process.env.CAP_SECRET_KEY;
    expect(await captchaGate(null)).toEqual({ ok: true });
    expect(await captchaGate("anything")).toEqual({ ok: true });
  });

  test("refuses a missing token before it ever calls the verifier", async () => {
    // With the keys set but no token, the answer must be a 400 with `captcha_required` -
    // and it must not be `unavailable`, which would tell the user the service is down when
    // they simply have not solved the widget yet.
    process.env.CAP_SITE_KEY = "site";
    process.env.CAP_SECRET_KEY = "secret";
    try {
      const gate = await humanCheckGate("cap-local", "   ");
      expect(gate.ok).toBe(false);
      if (gate.ok) throw new Error("unreachable");
      expect(gate.status).toBe(400);
      expect(gate.body.error.code).toBe("CAPTCHA_REQUIRED");
    } finally {
      delete process.env.CAP_SITE_KEY;
      delete process.env.CAP_SECRET_KEY;
    }
  });

  test("a turnstile mode with a token but no keys is still a no-op", async () => {
    // A mode can be chosen before its keys exist. The registry keeps the choice, so the gate
    // has to survive it rather than refuse every sign-in on an instance that is still being
    // configured.
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
    expect(await humanCheckGate("turnstile", "token")).toEqual({ ok: true });
  });
});
