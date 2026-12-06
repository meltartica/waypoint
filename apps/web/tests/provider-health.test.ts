/**
 * The three-state dot on a provider card.
 *
 * The failure this exists for: a card that says "Configured" while its credential expired eight
 * hours ago. Every list looks fine, routing finds a dead account, and the request fails exactly when
 * someone trusts the green tick. The states are the three an operator acts on differently - nothing
 * set up, set up and broken, ready - and the whole judgement is one function so a card and a row
 * cannot disagree.
 *
 * Pure: no network, no React.
 */
import { describe, expect, test } from "bun:test";

const { healthDotClass, providerHealth } = await import("../src/lib/provider-health.ts");

const now = 1_700_000_000_000;

describe("providerHealth", () => {
  test("no accounts is grey, not red", () => {
    expect(providerHealth(undefined, now)).toEqual({ tone: "none", label: "Not configured" });
    expect(providerHealth([], now).tone).toBe("none");
    expect(healthDotClass("none")).toContain("muted");
  });

  test("a working credential is green", () => {
    expect(providerHealth([{ apiKey: "sk-live" }], now).tone).toBe("ok");
    expect(healthDotClass("ok")).toContain("emerald");
  });

  test("an expired OAuth token is red, and says which", () => {
    // `tokenExpiresAt` is Unix SECONDS; reading it as milliseconds puts this in 1970.
    const health = providerHealth([{ accessToken: "t", tokenExpiresAt: Math.floor(now / 1000) - 60 }], now);
    expect(health.tone).toBe("bad");
    expect(health.label).toBe("Credential expired");
    expect(healthDotClass("bad")).toContain("destructive");
  });

  test("a token that has time left is green", () => {
    expect(providerHealth([{ accessToken: "t", tokenExpiresAt: Math.floor(now / 1000) + 600 }], now).tone).toBe("ok");
  });

  test("an expired web session is red too", () => {
    const health = providerHealth(
      [{ hasSessionCookie: true, sessionExpiresAt: new Date(now - 1000).toISOString() }],
      now,
    );
    expect(health.tone).toBe("bad");
  });

  test("a switched-off account cannot serve, and one healthy sibling still can", () => {
    const expired = { apiKey: "sk", active: false };
    expect(providerHealth([expired], now)).toEqual({ tone: "bad", label: "Switched off" });
    // Routing finds the healthy one, so the card is green even though a row is broken.
    expect(providerHealth([expired, { apiKey: "sk-live" }], now).tone).toBe("ok");
  });

  test("an account with no credential is red rather than assumed fine", () => {
    expect(providerHealth([{}], now)).toEqual({ tone: "bad", label: "No credential" });
  });
});

describe("the list route blanks every credential", () => {
  test("presence comes from `hasCredential`, not from a field the payload strips", () => {
    // The reported bug: keyed providers drew the red dot because `apiKey` is `undefined` in
    // `GET /accounts` (only `apiKeyMasked` survives) and the credential check saw nothing.
    const maskeKeyed = { hasCredential: true, active: true };
    expect(providerHealth([maskeKeyed], now).tone).toBe("ok");
  });

  test("a masked key with no `hasCredential` still cannot be read as present", () => {
    // An older API: the field is absent and the key is blanked, so this is a false negative by
    // construction - the reason the server now reports presence explicitly.
    expect(providerHealth([{ apiKey: undefined, apiKeyMasked: "sk_ab…" }], now).tone).toBe("bad");
  });

  test("an account with `hasCredential: false` is red even though the row exists", () => {
    expect(providerHealth([{ hasCredential: false }], now)).toEqual({ tone: "bad", label: "No credential" });
  });
});
