/*
 * Cap siteverify: which answers mean "the token is bad" and which mean "Cap is not
 * answering".
 *
 * The two need opposite responses, and confusing them is how a captcha becomes a lockout.
 * `invalid` is the user's problem - solve the widget again. `unavailable` is the
 * instance's, and telling the user to solve it again would be a loop they cannot escape,
 * because the thing that mints tokens is the thing that is down.
 *
 * The mapping was written from Cap's own source rather than from the docs, because the
 * status codes carry the meaning: 400 for a malformed token, 403 for an expired one, 404
 * for one it has never seen or has already spent. All three are one fact to this caller.
 *
 * A 200 with `success: false` is the case that is easy to get wrong: it is not a transport
 * failure, so it must not read as `unavailable`; Cap answered, and the answer was no.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { captchaGate, interpretSiteverify, siteverifyUrl } = await import("../src/services/captcha.js");

describe("siteverify outcomes", () => {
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

describe("the gate", () => {
  test("is a no-op when no captcha is configured", async () => {
    // The whole switch is the two env vars, and this is the branch that keeps an instance
    // without a captcha working. If a gate ever demanded a token unconditionally, every
    // login on every default install would answer 400 - so the no-op is asserted, not
    // assumed.
    delete process.env.CAP_SITE_KEY;
    delete process.env.CAP_SECRET_KEY;
    expect(await captchaGate(null)).toEqual({ ok: true });
    expect(await captchaGate("anything")).toEqual({ ok: true });
  });

  test("refuses a missing token before it ever calls Cap", async () => {
    // With the keys set but no token, the answer must be a 400 with `captcha_required` -
    // and it must not be `unavailable`, which would tell the user the service is down when
    // they simply have not solved the widget yet.
    process.env.CAP_SITE_KEY = "site";
    process.env.CAP_SECRET_KEY = "secret";
    try {
      const gate = await captchaGate("   ");
      expect(gate.ok).toBe(false);
      if (gate.ok) throw new Error("unreachable");
      expect(gate.status).toBe(400);
      expect(gate.body.error.code).toBe("CAPTCHA_REQUIRED");
    } finally {
      delete process.env.CAP_SITE_KEY;
      delete process.env.CAP_SECRET_KEY;
    }
  });
});

describe("siteverify url", () => {
  test("the site key is in the path, because that is where Cap mounts it", () => {
    // `/:siteKey/siteverify`, not `/siteverify?key=`. Getting this wrong answers 404,
    // which `interpretSiteverify` would read as a bad token - a misconfiguration that
    // presents as "every captcha fails".
    expect(siteverifyUrl({ siteKey: "abc123", secretKey: "sk-x", endpoint: "http://cap:3000" })).toBe(
      "http://cap:3000/abc123/siteverify",
    );
  });
});
