import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

/**
 * The About dialog shows facts about THIS build, so none of them are typed into
 * a component: the version, the module list and the author are read from the
 * real manifests here, the commit count comes from git, and the result is
 * shipped to the app as the `__WAYPOINT_ABOUT__` define constant.
 *
 * A `define` (rather than an imported JSON file) is deliberate: `tsc --noEmit`
 * runs before a build has ever produced that file, so an import would fail the
 * typecheck on a fresh clone. The constant's type lives in
 * `apps/web/src/about-manifest.d.ts`, which is committed and always present.
 */
const repoRoot = path.resolve(__dirname, "../..");
const webRoot = path.resolve(__dirname, ".");

/** Where the gathered manifest is written for inspection (gitignored). */
const snapshotPath = path.join(webRoot, "src/generated/about.json");

type PackageManifest = {
  name?: string;
  version?: string;
  author?: string | { name?: string; email?: string };
  repository?: string | { url?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type ModuleRow = {
  name: string;
  version: string;
  /** Manifests that declare it, e.g. ["waypoint", "@waypoint/web"]. */
  workspaces: string[];
};

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Every workspace manifest: the root plus apps/* and packages/*. */
function manifests(): Array<{ dir: string; manifest: PackageManifest }> {
  const found: Array<{ dir: string; manifest: PackageManifest }> = [];
  const root = readJson<PackageManifest>(path.join(repoRoot, "package.json"));
  if (root) found.push({ dir: repoRoot, manifest: root });
  for (const group of ["apps", "packages"]) {
    const groupDir = path.join(repoRoot, group);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(groupDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = path.join(groupDir, entry);
      const manifest = readJson<PackageManifest>(path.join(dir, "package.json"));
      if (manifest && fs.existsSync(dir)) found.push({ dir, manifest });
    }
  }
  return found;
}

/**
 * The version actually installed, not the declared range. Bun keeps real
 * `node_modules` beside each workspace, so the workspace is checked first and
 * the root hoist second; a workspace package (`@waypoint/types`) resolves to
 * its own manifest version.
 */
function installedVersion(
  name: string,
  fromDir: string,
  byName: Map<string, PackageManifest>,
): string | null {
  const workspace = byName.get(name);
  if (workspace?.version) return workspace.version;
  for (const base of [fromDir, repoRoot]) {
    const manifest = readJson<PackageManifest>(
      path.join(base, "node_modules", name, "package.json"),
    );
    if (manifest?.version) return manifest.version;
  }
  return null;
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      // Never throw: a source tarball has no repository, and the callers have
      // fallbacks. The Docker build DOES have both `.git` and a git binary (see
      // apps/web/Dockerfile), because the About dialog reports the real commit.
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function collectModules(): ModuleRow[] {
  const all = manifests();
  const byName = new Map(all.map(({ manifest }) => [manifest.name ?? "", manifest]));
  const rows = new Map<string, ModuleRow>();

  for (const { dir, manifest } of all) {
    const owner = manifest.name ?? path.basename(dir);
    for (const field of ["dependencies", "devDependencies"] as const) {
      for (const [name, range] of Object.entries(manifest[field] ?? {})) {
        const version =
          installedVersion(name, dir, byName) ?? range.replace(/^[\^~]|^workspace:/, "");
        const key = `${name}@${version}`;
        const row = rows.get(key) ?? { name, version, workspaces: [] };
        if (!row.workspaces.includes(owner)) row.workspaces.push(owner);
        rows.set(key, row);
      }
    }
  }

  return [...rows.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

function repoWebUrl(): string {
  const fromGit = git(["remote", "get-url", "origin"]);
  const url =
    fromGit ?? (() => {
      const declared = readJson<PackageManifest>(path.join(repoRoot, "package.json"))?.repository;
      return typeof declared === "string" ? declared : (declared?.url ?? null);
    })();
  // Normalise git@github.com:owner/repo.git and .../repo.git to a web URL.
  return (url ?? "https://github.com/meltartica/waypoint")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "");
}

let cached: unknown;

function collectAbout() {
  if (cached) return cached;
  const root = readJson<PackageManifest>(path.join(repoRoot, "package.json")) ?? {};
  const author =
    typeof root.author === "string"
      ? { name: root.author, email: "" }
      : { name: root.author?.name ?? "", email: root.author?.email ?? "" };
  const modules = collectModules();
  const commits = Number(git(["rev-list", "--count", "HEAD"]) ?? 0);

  cached = {
    version: root.version ?? "0.0.0",
    commits: Number.isFinite(commits) ? commits : 0,
    sha: git(["rev-parse", "--short", "HEAD"]) ?? "unknown",
    repository: repoWebUrl(),
    author: author.name ? author : null,
    generatedAt: new Date().toISOString(),
    moduleCount: new Set(modules.map((m) => m.name)).size,
    modules,
  };
  return cached;
}

/** Exposed for the About dialog, and for checking the gather step in isolation. */
export function aboutManifest() {
  return collectAbout();
}

function writeSnapshot(): void {
  const json = JSON.stringify(collectAbout(), null, 2);
  try {
    if (readJson<unknown>(snapshotPath) && fs.readFileSync(snapshotPath, "utf8") === json) {
      return; // identical content, so dev never churns its own watcher
    }
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, json);
  } catch {
    // The snapshot is a convenience, never a build input.
  }
}

function aboutPlugin(): Plugin {
  return {
    name: "waypoint:about-manifest",
    config() {
      return {
        define: {
          __WAYPOINT_ABOUT__: JSON.stringify(collectAbout()),
        },
      };
    },
    configResolved() {
      writeSnapshot();
    },
    buildStart() {
      const about = collectAbout() as {
        version: string;
        commits: number;
        sha: string;
        modules: unknown[];
      };
      this.info(
        `about manifest: v${about.version}, ${about.commits} commits (${about.sha}), ${about.modules.length} modules`,
      );
    },
  };
}


/**
 * The Vite dev server equivalent of the nginx `/chat` block.
 *
 * `chat.html` is a real file, so Vite serves it at `/chat.html` and nothing
 * else: a click to `/chat` in dev would fall through to the SPA fallback, get
 * `index.html`, boot the CONSOLE bundle, and then be handed to that bundle's
 * catch-all - which reloads for a path it does not serve. One redirect into an
 * endless page reload. Rewriting the request (not the address bar) keeps the
 * browser URL at `/chat` so the client router still resolves the real path.
 */
function chatPagePlugin(): Plugin {
  return {
    name: "waypoint:chat-page",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const pathOnly = (req.url ?? "/").split("?")[0];
        if (pathOnly === "/chat" || pathOnly.startsWith("/chat/")) {
          req.url = "/chat.html";
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), aboutPlugin(), chatPagePlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    // Faster HMR
    hmr: {
      overlay: false,
    },
    proxy: {
      // The dashboard UI talks to the API under /api/*, which is stripped
      // before forwarding (/api/tokens/analytics -> /tokens/analytics).
      "/api": {
        target: "http://localhost:3002",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
      // OpenAI-compatible clients call /v1/* with no prefix, so expose the API's
      // own paths verbatim (/v1/models -> /v1/models) rather than under /api.
      "/v1": {
        target: "http://localhost:3002",
        changeOrigin: true,
      },
      // Cap, the login form's human check. Mirrors the nginx `/cap/` block so the
      // widget's endpoint is the same string in dev and in the container: the path
      // is stripped and forwarded to the `cap` compose service, which is published
      // on 8330 here (no compose port is published by default, so start one or
      // point this at wherever Cap runs).
      "/cap": {
        target: "http://localhost:8330",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/cap/, ""),
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    minify: "esbuild",
    target: "esnext",
    // Three documents, three bundles: the console (`index.html`), chat
    // (`chat.html`), and the standalone status page (`status.html`). This is what
    // makes the split real - with a single input the build would emit one entry
    // and the pages would load the same code.
    rollupOptions: {
      input: {
        index: path.resolve(webRoot, "index.html"),
        chat: path.resolve(webRoot, "chat.html"),
        status: path.resolve(webRoot, "status.html"),
      },
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom", "react-router-dom"],
          "vendor-state": ["@reduxjs/toolkit", "react-redux", "redux-persist", "@tanstack/react-query"],
          "vendor-ui": ["lucide-react", "class-variance-authority", "clsx", "tailwind-merge"],
        },
      },
    },
  },
  // Optimize deps for faster dev server
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-router-dom",
      "@reduxjs/toolkit",
      "react-redux",
      "redux-persist",
      "@tanstack/react-query",
      "axios",
      "lucide-react",
      "clsx",
      "tailwind-merge",
      "class-variance-authority",
      "@radix-ui/react-tooltip",
      "@radix-ui/react-slot",
      "@radix-ui/react-collapsible",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-separator",
      "@radix-ui/react-avatar",
      "@radix-ui/react-dialog",
      "recharts",
    ],
    exclude: ["framer-motion"],
  },
});
