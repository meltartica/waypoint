/*
 * The provider-spec contract, guarded.
 *
 * Every provider used to be declared in twelve places: the `ProviderName` union,
 * an adapter file, the barrel, the `registerAdapter` list, the dashboard
 * catalogue, the discovery switch, `PROVIDER_MAP`, `NO_QUOTA_PROVIDERS`, and
 * three separate endpoint tables in the web app. Adding one meant finding all
 * twelve, and the failure mode of missing one was silence rather than an error:
 * `ProviderRouter` skips an unregistered provider with `if (!adapter) continue`,
 * so an account whose provider was half-declared answered `All providers in
 * fallback chain exhausted` — indistinguishable from every upstream being down.
 *
 * The specs are now the single source, and these cases are what keep it single:
 * each one fails on a specific way the declaration can come apart. None of them
 * needs a database, a credential or Docker.
 */
import { expect, test } from "bun:test";

import { PROVIDER_SPECS, PROVIDER_SPECS_BY_ID, providerSpec } from "@waypoint/adapters";
import { PROVIDER_MAP, WAYPOINT_PROVIDERS_BY_MODELS_DEV } from "../src/services/pricing.js";
import { NO_QUOTA_PROVIDERS } from "../src/services/quota.js";

test("every spec registers an adapter under its own id", () => {
  // This is the defect that made a provider unreachable while looking declared:
  // `registerAdapter` keys the map on `adapter.name`, NOT on the spec id, so a
  // spec whose adapter reports a different name registers nothing findable.
  // `gemini-adapter` declaring `name = "google"` is the case that would break it.
  for (const spec of PROVIDER_SPECS) {
    const adapter = spec.create();
    expect(`${spec.id} -> ${adapter.name}`).toBe(`${spec.id} -> ${spec.id}`);
  }
});

test("provider ids are unique, so the map does not silently lose one", () => {
  // `PROVIDER_SPECS_BY_ID` is built from the array; a duplicate id would keep the
  // last spec and drop the first with no other symptom.
  const ids = PROVIDER_SPECS.map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(PROVIDER_SPECS_BY_ID.size).toBe(PROVIDER_SPECS.length);
});

test("a spec is reachable by id, and only by a real one", () => {
  for (const spec of PROVIDER_SPECS) {
    expect(providerSpec(spec.id)?.id).toBe(spec.id);
  }
  // `custom` was in the union with no adapter. It must stay unknown rather than
  // resolving to something, because resolving would re-create the silent skip.
  expect(providerSpec("custom")).toBeUndefined();
  expect(providerSpec("not_a_provider")).toBeUndefined();
});

test("the dashboard catalogue has a label and a credential kind for every spec", () => {
  // `GET /providers` is built from these, and the web app's dialogs branch on
  // `type` to decide whether to ask for an API key or an OAuth flow.
  for (const spec of PROVIDER_SPECS) {
    expect(spec.label.length).toBeGreaterThan(0);
    expect(["api_key", "oauth"]).toContain(spec.credential);
  }
});

test("pricing knows every spec, and null modelsDevId means genuinely unpriced", () => {
  // A provider missing from `PROVIDER_MAP` is unpriced by accident; a provider
  // mapped to `null` is unpriced on purpose. Collapsing the two would make a
  // forgotten entry look like a deliberate decision.
  for (const spec of PROVIDER_SPECS) {
    expect(Object.prototype.hasOwnProperty.call(PROVIDER_MAP, spec.id)).toBe(true);
    expect(PROVIDER_MAP[spec.id as keyof typeof PROVIDER_MAP]).toBe(spec.modelsDevId);
  }
  const unpriced = PROVIDER_SPECS.filter((s) => s.modelsDevId === null).map((s) => s.id);
  for (const id of unpriced) {
    expect(PROVIDER_MAP[id as keyof typeof PROVIDER_MAP]).toBeNull();
  }
});

test("a models.dev id shared by two providers is reversible", () => {
  // `openai` and `codex` both bill as models.dev `openai`, so the reverse index
  // is many-to-one and must list both. A one-to-one map would drop one of them
  // and its requests would lose their display name.
  for (const spec of PROVIDER_SPECS) {
    if (!spec.modelsDevId) continue;
    const back = WAYPOINT_PROVIDERS_BY_MODELS_DEV.get(spec.modelsDevId) ?? [];
    expect(back).toContain(spec.id);
  }
  expect(WAYPOINT_PROVIDERS_BY_MODELS_DEV.get("openai")).toEqual(
    expect.arrayContaining(["openai", "codex"]),
  );
});

test("a provider with no quota meter is exempt by default", () => {
  // The old set was hand-written, so a new provider was forgotten into a
  // permanent "No quota source is known for this provider" card. Deriving it
  // means the exemption is the default and only a real meter needs declaring.
  for (const spec of PROVIDER_SPECS) {
    const exempt = NO_QUOTA_PROVIDERS.has(spec.id);
    expect(`${spec.id}:${exempt}`).toBe(`${spec.id}:${spec.quota === null}`);
  }
  expect(NO_QUOTA_PROVIDERS.has("github_copilot")).toBe(false);
  expect(NO_QUOTA_PROVIDERS.has("codex")).toBe(false);
  expect(NO_QUOTA_PROVIDERS.has("opencode_go")).toBe(false);
});

test("declared endpoints and the default endpoint agree", () => {
  // The dialogs render the single endpoint as read-only and pre-fill it from the
  // default, so a provider with one endpoint whose default is something else
  // shows a field the user cannot change to the value that will be used.
  for (const spec of PROVIDER_SPECS) {
    if (spec.endpoints.length === 1 && spec.defaultEndpoint) {
      expect(`${spec.id}:${spec.endpoints[0].url}`).toBe(`${spec.id}:${spec.defaultEndpoint}`);
    }
  }
});

test("a discovery dialect that needs a path has one", () => {
  // `bearer` may omit the path (defaults to /models); the other two are
  // provider-specific paths that cannot be guessed, so an empty one is a bug.
  for (const spec of PROVIDER_SPECS) {
    if (spec.discovery.kind === "x-api-key" || spec.discovery.kind === "query-key") {
      expect(`${spec.id}:${spec.discovery.path.length > 0}`).toBe(`${spec.id}:true`);
    }
    if (spec.discovery.kind !== "custom") {
      // `discovery: bearer` requires a URL; `custom` providers handle their own.
      expect(`${spec.id}:${spec.modelsUrl !== null}`).toBe(`${spec.id}:true`);
    }
  }
});
