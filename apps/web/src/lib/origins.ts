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
 *    Each origin has one, with its own session - there is no "sign in once and
 *    both work", because sharing the token is the exact thing the split
 *    removes.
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

/** The absolute origin of `name`, or "" when it is the same origin as this one. */
export function originOf(name: DocumentName): string {
  if (name === currentDocument) return "";
  return alignHost(trimOrigin(window.__DOCUMENT_ORIGINS__?.[name]));
}

/**
 * An absolute URL for `path` in `name`, or `path` itself when that is this
 * document (or when its origin is unknown, which is the dev default).
 *
 * Callers use it on every link that leaves the shell: the sidebar's Chat entry,
 * chat's way back to the console, and the router fallbacks that answer a path
 * belonging to the other document.
 */
export function documentUrl(name: DocumentName, path: string): string {
  const origin = originOf(name);
  return origin ? `${origin}${path}` : path;
}

/** Where the logo and the post-login redirect land in THIS document. */
export function homePath(): string {
  return currentDocument === "chat" ? "/chat" : "/console";
}

/**
 * This document's own login page.
 *
 * `/login` exists in both, each with its own session, and reads the same on both
 * because the path is the same string - a `loginPath()` that returned different
 * paths per shell would be a bug waiting for the first shared component.
 */
export function loginPath(): string {
  return "/login";
}
