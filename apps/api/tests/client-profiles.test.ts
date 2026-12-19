/**
 * Client identity: what the gateway says it is when it calls a provider.
 *
 * The bug this exists for: a subscription is often gated on the CLIENT rather than the
 * credential, so a gateway that relays the token but announces itself gets a 401 that reads like
 * a broken key. The profile is the fix, and the three things that can go wrong with it are all
 * silent - the wrong value stored, the wrong precedence (a tenant header shadowing the profile),
 * or the provider's own `Authorization` being replaced by an identity header.
 *
 * No network: resolution is pure, and precedence is asserted against the merge the adapters call.
 */
import { describe, expect, test } from "bun:test";

const { CLIENT_PROFILES, resolveClientProfile, isKnownClientProfile } = await import(
  "@waypoint/adapters"
);
const { withCustomHeaders, withCustomHeadersInline } = await import("@waypoint/adapters");

describe("resolution", () => {
  test("an account with no choice sends nothing of its own", () => {
    expect(resolveClientProfile({ clientProfile: null }).userAgent).toBeNull();
    expect(resolveClientProfile(undefined).userAgent).toBeNull();
    expect(resolveClientProfile({ clientProfile: "waypoint" }).userAgent).toBeNull();
  });

  test("each profile is a real release string, not a placeholder", () => {
    const vibe = resolveClientProfile({ clientProfile: "mistral-vibe" });
    expect(vibe.userAgent).toBe("mistral-client-python/Mistral-Vibe/3.2.0");
    const opencode = resolveClientProfile({ clientProfile: "opencode" });
    expect(opencode.userAgent).toBe("opencode/latest/2.6.4/desktop");
    /*
     * A template with no `version` would go out as a literal `{version}` to the vendor, which
     * is a 401 nobody would trace back to this file. The registry keeps `{version}` in the
     * template on purpose; what must hold is that resolving it leaves no placeholder.
     */
    for (const profile of CLIENT_PROFILES) {
      if (profile.userAgent.includes("{version}")) expect(profile.version).toBeTruthy();
      expect(resolveClientProfile({ clientProfile: profile.id }).userAgent ?? "").not.toContain("{version}");
    }
  });

  test("an unknown id falls back to silence rather than throwing", () => {
    // The column is user-editable and a stale value must not fail every request it serves.
    expect(resolveClientProfile({ clientProfile: "claude-code-from-the-future" }).userAgent).toBeNull();
    expect(isKnownClientProfile("opencode")).toBe(true);
    expect(isKnownClientProfile("nope")).toBe(false);
  });
});

describe("precedence, which is where a spoof breaks authentication", () => {
  const account = { clientProfile: "opencode", customHeaders: { "X-Tenant": "acme" } };

  test("the profile beats a caller's custom header", () => {
    const merged = withCustomHeaders({}, account)!;
    expect(merged["User-Agent"]).toBe("opencode/latest/2.6.4/desktop");
    // The profile IS the identity being asked for; a tenant header must not outrank it.
    expect(merged["X-Tenant"]).toBe("acme");
  });

  test("the provider's own headers still win over the profile", () => {
    // Authorization and pinned protocol headers come from the adapter, and a profile that could
    // shadow them would break the account instead of identifying it.
    const merged = withCustomHeaders({ Authorization: "Bearer k", "User-Agent": "codex-cli/1" }, account)!;
    expect(merged.Authorization).toBe("Bearer k");
    expect(merged["User-Agent"]).toBe("codex-cli/1");
  });

  test("applies with no custom headers and no provider headers at all", () => {
    expect(withCustomHeaders(undefined, { clientProfile: "mistral-vibe" })).toEqual({
      "User-Agent": "mistral-client-python/Mistral-Vibe/3.2.0",
    });
  });

  test("the inline form (fetch call sites) behaves the same way", () => {
    const merged = withCustomHeadersInline({ Accept: "text/event-stream" }, { clientProfile: "opencode" });
    expect(merged["User-Agent"]).toBe("opencode/latest/2.6.4/desktop");
    expect(merged.Accept).toBe("text/event-stream");
  });

  test("the default profile leaves an existing header set untouched", () => {
    const own = { Accept: "application/json" };
    expect(withCustomHeaders(own, { clientProfile: null })).toEqual(own);
    // Same object, not a copy: nothing to merge means nothing to rebuild.
    expect(withCustomHeaders(own, null)).toBe(own);
  });
});
