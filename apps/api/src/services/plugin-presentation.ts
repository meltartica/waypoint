/** Decrypting a stored manifest, and letting first-party presentation follow the current built-in. */
import { decryptSafe } from "./personal-crypto.js";
import { builtinManifest, findBuiltinPlugin } from "./plugin-builtins.js";
import { manifestSchema, type PluginManifest } from "./plugin-manifest.js";

export type Manifest = PluginManifest;

export function readManifest(ciphertext: string): Manifest {
  const plain = decryptSafe(ciphertext);
  if (!plain) throw new Error("The plugin manifest could not be read.");
  return manifestSchema.parse(JSON.parse(plain));
}

/**
 * First-party presentation (theme + UI) follows the current built-in definition,
 * so an install made before a new slot existed receives it. A person's edits to
 * the copy's skills are left alone.
 */
export function presentManifest(row: { manifest: string; source: string | null }): Manifest {
  const stored = readManifest(row.manifest);
  const builtin = row.source ? findBuiltinPlugin(row.source) : null;
  if (!builtin) return stored;
  const current = builtinManifest(builtin);
  return {
    ...stored,
    ...(current.theme ? { theme: current.theme } : {}),
    ...(current.ui ? { ui: current.ui } : {}),
  };
}
