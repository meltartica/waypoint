/*
 * Drift guards for the provider declaration.
 *
 * `provider-specs.test.ts` proves the specs are internally consistent. These
 * cases prove the specs are COMPLETE, which is a different question and the one
 * that actually bit: `custom` sat in the `ProviderName` union with no adapter for
 * as long as anyone looked, because nothing compared the union to the registry.
 * `tsc` cannot catch it either — the union is a supertype of the specs, so an
 * extra member is legal and simply never used, until an account picks it and the
 * router skips it with `if (!adapter) continue`.
 *
 * A source scan rather than codegen: generating the barrel would add a build
 * step to a repo whose whole gate is `tsc` plus `bun test`, while a test that
 * reads the same files fails the same gate with no new machinery. Adding a
 * provider still means touching `providers/index.ts` — the point is that
 * forgetting to is now loud.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { PROVIDER_SPECS } from "@waypoint/adapters";

const REPO = join(import.meta.dir, "../../..");
const PROVIDERS_DIR = join(REPO, "packages/adapters/src/providers");
const TYPES_INDEX = join(REPO, "packages/types/src/index.ts");

/** `deepseek-web` -> `deepseek_web`, so a folder and an id can be compared. */
function asId(folder: string): string {
  return folder.replace(/-/g, "_");
}

test("every provider folder is registered, and every spec has a folder", () => {
  // A folder nobody imports is a provider that exists in the tree and nowhere
  // else: its adapter is never constructed, so `spec.create()` cannot be reached
  // and the id is not routable. This is the direction a missing barrel entry
  // fails in, and it produces no error anywhere else.
  const folders = readdirSync(PROVIDERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const registered = PROVIDER_SPECS.map((spec) => spec.id).sort();

  expect(folders.map(asId)).toEqual(registered);
});

test("each provider folder carries both files the pattern expects", () => {
  // `provider.ts` is the spec (always present) and `adapter.ts` is the wire
  // implementation. The seven OpenAI-shaped providers legitimately have no
  // `adapter.ts` because the factory builds them, so only the spec is required
  // of everyone; a folder missing `provider.ts` is a folder that declares
  // nothing.
  for (const entry of readdirSync(PROVIDERS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    expect(`${entry.name}:${existsSync(join(PROVIDERS_DIR, entry.name, "provider.ts"))}`).toBe(
      `${entry.name}:true`,
    );
  }
});

test("the ProviderName union has exactly one member per spec", () => {
  // The union is a supertype, so an extra member typechecks and an account can
  // still be created with it. Parsing the source is the only way to see it from
  // a test, and it is the comparison that was missing.
  const source = readFileSync(TYPES_INDEX, "utf8");
  const declaration = source.match(/export type ProviderName =([\s\S]*?);/);
  expect(declaration).not.toBeNull();

  const members = [...declaration![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  const ids = PROVIDER_SPECS.map((spec) => spec.id).sort();

  expect(members).toEqual(ids);
});

test("no adapter declares a name other than its provider id", () => {
  // `registerAdapter` keys the router's map on `adapter.name`, so an adapter
  // whose name differs from its spec id registers under a key nothing looks up.
  // `gemini-adapter.ts` declaring `name = "google"` is the real case: correct
  // today, and exactly the shape that would break if the folder were renamed.
  for (const spec of PROVIDER_SPECS) {
    expect(`${spec.id}:${spec.create().name}`).toBe(`${spec.id}:${spec.id}`);
  }
});
