/*
 * Which document this bundle is, and where the other one lives.
 *
 * The console (:3000) and chat (:3100) are two ORIGINS, not two paths on one.
 * That is what makes the split a security boundary rather than a naming
 * convention: an origin owns its localStorage, its cookies and its service
 * workers, so a script running in the chat document cannot read the console's
 * access token, and `/:3000/console` is not a path anything on :3100 can reach
 * with a `fetch`.
 *
 * Two things follow, and they are the only things this module is for:
 *
 * 1. A link that leaves for the other shell is a full URL, not a route. The
 *    address is a deployment fact (a port in compose, a domain behind a proxy),
 *    so it cannot be baked into the bundle - `origins.js` carries it and nginx
 *    rewrites that file from the environment at container start. Empty means
 *    "same origin", which is what the Vite dev server and a bare nginx run
 *    look like; every helper below then returns a relative path, which is the
 *    behaviour both documents had before they were split.
 *
 * 2. A document that is redirected to `/login` has to mean ITS OWN login page.
 *    Each origin has one and its own localStorage. With `AUTH_COOKIE_DOMAIN` set
 *    to the shared parent (`.wincs.dev`), the console's HTTP-only refresh cookie
 *    reaches chat too, so `RequireAuth` asks `/auth/refresh` once and lands
 *    signed in without a second login.
 */

/** The two documents. One bundle each, one origin each. */
export type DocumentName = "console" | "chat";

/** What `/origins.js` puts on `window`. Absent values mean "same origin". */
type DocumentOrigins = { console?: string; chat?: string };

declare global {
  interface Window {
    __DOCUMENT_ORIGINS__?: DocumentOrigins;
  }
}

let currentDocument: DocumentName = "console";

/**
 * Strip a trailing slash so a path can be appended directly.
 *
 * `http://localhost:3100/` + `/chat` is `//chat`, which nginx answers with a 301
 * to a different origin spelling than the operator configured - and the browser
 * then treats it as yet another origin.
 */
function trimOrigin(origin: string | undefined): string {
  return (origin ?? "").trim().replace(/\/+$/, "");
}

/**
 * Record which document this bundle is.
 *
 * Called once from `mountApp`, before the first render, because the first link
 * a sidebar renders already needs to know whether it crosses an origin.
 */
export function declareDocument(name: DocumentName) {
  currentDocument = name;
  // Also on the element, so a stylesheet, a debugging session or a test can see
  // which bundle drew the page without reading the module state.
  document.documentElement.dataset.document = name;
}

/** Which document the running bundle is. */
export function currentDocumentName(): DocumentName {
  return currentDocument;
}

/** Hostnames that name the same machine. `location.hostname` keeps the brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function currentHostname(): string {
  return typeof location === "undefined" ? "" : location.hostname;
}

/**
 * Keep a configured origin on the hostname the browser is actually using.
 *
 * `localhost` and `127.0.0.1` are two origins to a browser, so an operator who
 * configures `localhost:3000` while browsing `127.0.0.1:3000` would cross into a
 * shell with no session and appear signed out - the split would look broken on
 * the one machine it is developed on. When both names are loopback aliases the
 * viewer's spelling wins; anything else (a real domain, two different hosts) is
 * left exactly as configured, because only the operator knows those.
 *
 * `here` is a parameter so a test can exercise this without a browser.
 */
export function alignHost(origin: string, here: string = currentHostname()): string {
  if (!origin) return origin;
  try {
    const url = new URL(origin);
    const sameHost = url.hostname === here;
    if (!sameHost && here && LOOPBACK_HOSTS.has(url.hostname) && LOOPBACK_HOSTS.has(here)) {
      url.hostname = here;
    }
    return url.origin;
  } catch {
    // Not a URL (a bare "/path" or a typo): hand it back untouched so the
    // failure shows up as the link it is rather than as an exception here.
    return origin;
  }
}

/** Hostname of an absolute URL, or null when it is not one. */
function hostOf(origin: string): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}

/**
 * The first hostname label each shell answers on, most likely first.
 *
 * `waypoint` before `console`: this project's own deployment serves the dashboard on
 * `waypoint.<domain>` and chat on `chat.<domain>`, so that is the pair a derivation
 * should produce. `console` is accepted as an INCOMING label - a `console./chat.`
 * deployment still derives `chat.` from it - but it is not what the console is called
 * by default. A deployment that keeps `console.` for the dashboard sets
 * `CONSOLE_ORIGIN`, because from `chat.example.com` there is no way to tell whether the
 * other host is `waypoint.` or `console.`.
 */
const SHELL_LABELS: Record<DocumentName, readonly string[]> = {
  console: ["waypoint", "console"],
  chat: ["chat"],
};

/**
 * The other document on its sibling subdomain, or "" when this host has no such shape.
 *
 * `chat.wincs.dev` and `waypoint.wincs.dev` are one deployment with two hostnames, and
 * docker compose's `CONSOLE_ORIGIN` / `CHAT_ORIGIN` defaults still say
 * `http://localhost:3000` and `:3100` unless the operator sets them. Falling back to
 * that default in a deployment is how "Back to Console" sends a phone looking for a
 * gateway on its own loopback. The browser already knows the answer: the two hostnames
 * differ only in the first label, and only when that label is one this app uses. A
 * custom domain (`gw.example.com`) has no derivable sibling and is left to
 * configuration.
 *
 * `here` is a parameter so the rule can be tested without a browser.
 */
export function siblingOrigin(
  name: DocumentName,
  here: { hostname: string; protocol: string; port: string } = location,
): string {
  const labels = here.hostname.split(".");
  // A bare `localhost`, an IP, or `example.com`: nothing to derive from. Three labels
  // is the minimum that can be `label.domain.tld`.
  if (labels.length < 3) return "";
  const known = [...SHELL_LABELS.console, ...SHELL_LABELS.chat];
  if (!known.includes(labels[0])) return "";
  const host = [SHELL_LABELS[name][0], ...labels.slice(1)].join(".");
  return `${here.protocol}//${host}${here.port ? `:${here.port}` : ""}`;
}

/**
 * The absolute origin of `name`, or "" when it is the same origin as this one.
 *
 * Three cases, in order:
 *
 *  1. A configured origin that belongs to the same world as this page. "Same world"
 *     means both loopback or both not - a configured `http://localhost:3000` on a
 *     page served from `chat.wincs.dev` is the compose default, not a decision.
 *  2. No usable configuration, but a sibling subdomain: derive it.
 *  3. Otherwise hand back whatever was configured, even if it looks stale. A wrong
 *     link the operator can fix beats silently inventing a hostname.
 */
export function originOf(name: DocumentName): string {
  if (name === currentDocument) return "";

  const configured = alignHost(trimOrigin(window.__DOCUMENT_ORIGINS__?.[name]));
  const weAreLoopback = LOOPBACK_HOSTS.has(currentHostname());
  const configuredHost = hostOf(configured);

  if (configured && configuredHost && LOOPBACK_HOSTS.has(configuredHost) === weAreLoopback) {
    return configured;
  }

  return siblingOrigin(name) || configured;
}

/**
 * Where the chat document lives when there is only ONE origin.
 *
 * The prefix is a development-only artefact. In production each shell answers at the
 * root of its own origin (`console.example.com/`, `chat.example.com/`), so a path is
 * just a path. The Vite dev server still serves both documents from 5173, and there
 * `/` can only be one of them - so chat keeps `/chat` there, and only there. The same
 * map is what `BrowserRouter`'s basename reads, so the router and the links cannot
 * disagree about it.
 */
const DEV_BASENAME: Record<DocumentName, string> = { console: "", chat: "/chat" };

/** The basename this bundle's router should mount under (undefined in production). */
export function devBasename(name: DocumentName): string | undefined {
  if (!import.meta.env.DEV) return undefined;
  return DEV_BASENAME[name] || undefined;
}

/**
 * An absolute URL for `path` in `name`, or a path when that is this origin (or when
 * the other origin is unknown, which is the dev default).
 *
 * Callers use it on every link that leaves the shell: the sidebars, chat's way back
 * to the console, and the router fallbacks that answer a path belonging to the other
 * document. The dev basename is applied HERE rather than at each call site, so
 * `documentUrl("chat", "/tasks")` is `/chat/tasks` on a laptop and
 * `https://chat.example.com/tasks` in a deployment, with no caller knowing.
 */
export function documentUrl(name: DocumentName, path: string): string {
  const base = originOf(name) || devBasename(name) || "";
  if (!base) return path;
  const joined = `${base}${path}`;
  // "/chat" + "/" is "/chat/"; one spelling, so a typed URL and a rendered link agree.
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

/** Where the logo and the post-login redirect land in THIS document. */
export function homePath(): string {
  return documentUrl(currentDocument, "/");
}

/**
 * This document's own login page.
 *
 * `/login` exists in both, and reads the same on both because the path is the
 * same string - a `loginPath()` that returned different paths per shell would
 * be a bug waiting for the first shared component. A shared parent-domain
 * refresh cookie means a session started in one shell opens the other too.
 */
export function loginPath(): string {
  return "/login";
}
