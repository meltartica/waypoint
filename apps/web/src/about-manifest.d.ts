/**
 * Types for the build manifest that `apps/web/vite.config.ts` gathers at build
 * time and ships as the `__WAYPOINT_ABOUT__` define constant.
 *
 * This declaration file is committed and is the reason `tsc --noEmit` passes on
 * a fresh clone: the About dialog reads a constant that Vite injects, so no
 * generated file has to exist for the typecheck to resolve.
 */

interface AboutModule {
  /** Package name as declared in a manifest. */
  name: string;
  /** Version installed in node_modules, or the declared range if unresolved. */
  version: string;
  /** Manifests that declare it, e.g. "waypoint", "@waypoint/web". */
  workspaces: string[];
}

interface AboutManifest {
  /** `version` from the root package.json. */
  version: string;
  /** `git rev-list --count HEAD`, or 0 when git is unavailable. */
  commits: number;
  /** Short commit SHA, or "unknown" when git is unavailable. */
  sha: string;
  /** Web URL of the origin remote, normalised from its git form. */
  repository: string;
  author: { name: string; email: string } | null;
  generatedAt: string;
  /** Distinct package names across every workspace manifest. */
  moduleCount: number;
  modules: AboutModule[];
}

declare const __WAYPOINT_ABOUT__: AboutManifest;
