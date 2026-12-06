/**
 * Which addresses `fetch_url` may reach.
 *
 * Split from `web-fetch.ts` because it answers a different question - "is this destination
 * allowed" rather than "what does the response say" - and because it is the half a security
 * review reads in one piece. `fetch_url` is the only gateway tool that requests an address
 * the MODEL chose, from inside the cluster, so every rule here is load-bearing:
 *
 *  - only `http`/`https`;
 *  - no loopback, private, link-local, multicast or container hostname. A single-label
 *    host is refused outright, which is what covers `redis`, `postgres`, `api` and `cap`;
 *  - the hostname is RESOLVED and every returned address is checked, so a public name
 *    pointing at `10.0.0.5` is refused too.
 *
 * Redirects are validated by the caller, one hop at a time: `follow` would let a public URL
 * point the next request inward before any of this ran.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Is this address inside a network we must not reach?
 *
 * Written out rather than delegated: `net.isIP` tells us the family, not whether an
 * address is routable, and every "private range" library adds a dependency for one
 * comparison table. The IPv6 branches matter as much as IPv4 - `[::1]` and an
 * IPv4-mapped `::ffff:127.0.0.1` are the same attack as `127.0.0.1`.
 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // 192.0.0.0/24
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // multicast and reserved
    return false;
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    // IPv4-mapped (::ffff:10.0.0.1): the IPv4 rules apply to the tail.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isBlockedAddress(mapped[1]);
    if (/^f[cd]/.test(lower)) return true; // fc00::/7 unique local
    if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link local
    return false;
  }
  return true; // not an address at all
}

/**
 * Is this hostname one we refuse on sight?
 *
 * A single-label name is the container network: `redis`, `postgres`, `api`, `cap`,
 * `searxng`, `sandbox-python` are all exactly that, and so is `localhost`. Refusing the
 * shape rather than a list is what keeps this correct when a service is added.
 */
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (isIP(host)) return isBlockedAddress(host);
  if (!host.includes(".")) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  return false;
}

/** Resolve + check every address, so a public name pointing inward is refused. */
export async function assertFetchable(raw: string): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http and https can be fetched, not ${url.protocol.replace(":", "")}`);
  }
  if (isBlockedHostname(url.hostname)) {
    throw new Error(`${url.hostname} is not a public host`);
  }
  if (!isIP(url.hostname)) {
    const addresses = await lookup(url.hostname, { all: true }).catch(() => []);
    if (addresses.length === 0) throw new Error(`Could not resolve ${url.hostname}`);
    const blocked = addresses.find((a) => isBlockedAddress(a.address));
    if (blocked) throw new Error(`${url.hostname} resolves into a private network`);
  }
  return url.toString();
}
