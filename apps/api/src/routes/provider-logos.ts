/**
 * `GET /logos/:file`: a provider mark, from the cache or from models.dev.
 *
 * Public on purpose, like `/v1/models`. An `<img>` in the console cannot send an Authorization
 * header, so a gated route would mean fetching every mark through the axios instance and turning it
 * into a blob URL - a lot of machinery for a vendor's logo. Nothing here is more sensitive than
 * what models.dev serves to anyone.
 */
import { Hono } from "hono";
import { logoFor } from "../services/provider-logos.js";

export const providerLogoRoutes = new Hono();

providerLogoRoutes.get("/:file", async (c) => {
  const file = c.req.param("file") as string;
  if (!file.endsWith(".svg")) return c.notFound();

  const logo = await logoFor(file.slice(0, -4));
  if (!logo) return c.notFound();

  return c.body(logo.svg, 200, {
    "Content-Type": "image/svg+xml",
    /*
     * A day, not `immutable`: a provider does occasionally redraw its mark, and a year-long
     * immutable response is how every client keeps the old one after the fix. The ETag is what
     * makes the repeat request cheap rather than re-sending the body.
     */
    "Cache-Control": "public, max-age=86400",
    ETag: `"${logo.fetchedAt.getTime()}"`,
  });
});
