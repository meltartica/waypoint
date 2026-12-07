/**
 * `GET /link-preview?url=` and `GET /link-preview/image?url=&exp=&sig=`.
 *
 * The lookup is authenticated: a preview is read on behalf of a signed-in reader, and both of its
 * fetches go through `assertFetchable`, so a URL that came out of a model's tool result cannot reach the
 * cluster's own services.
 *
 * The image is NOT authenticated, and must not be: it is loaded by an `<img src>`, which carries no
 * `Authorization` header, so requiring one made every thumbnail a 401. The URL is signed instead (see
 * `signAsset`) - unreadable-by-strangers is what an open image proxy would be, unreachable-by-time is
 * what a leaked URL is.
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { fetchPreviewImage, previewFor, verifyAsset } from "../services/link-preview.js";

export const linkPreviewRoutes = new Hono();

/*
 * Registered before the `use("*")` because Hono applies middleware in the order it was added, and this
 * one route must not see `authMiddleware`.
 */
linkPreviewRoutes.get("/image", async (c) => {
  const target = verifyAsset({
    url: c.req.query("url"),
    exp: c.req.query("exp"),
    sig: c.req.query("sig"),
  });
  const image = target ? await fetchPreviewImage(target) : null;
  if (!image) return c.notFound();

  return c.body(new Uint8Array(image.body), 200, {
    "Content-Type": image.contentType,
    // A thumbnail of a page that rarely changes: a day at the edge, a week in the browser.
    "Cache-Control": "public, max-age=604800",
  });
});

/*
 * A favicon through the same image reader, for the reference lists. It is public for the same reason
 * `/image` is: an `<img>` cannot send the dashboard's bearer token. The host is the only input and it
 * is folded into a fixed DuckDuckGo URL, so this is not a general-purpose proxy.
 */
linkPreviewRoutes.get("/favicon", async (c) => {
  let host = "";
  try {
    const target = new URL(c.req.query("url") ?? "");
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("scheme");
    host = target.hostname;
  } catch {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: "A page URL is required." } }, 400);
  }

  const image = await fetchPreviewImage(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`);
  if (!image) return c.notFound();

  return c.body(new Uint8Array(image.body), 200, {
    "Content-Type": image.contentType,
    "Cache-Control": "public, max-age=604800",
  });
});

linkPreviewRoutes.use("*", authMiddleware);

linkPreviewRoutes.get("/", async (c) => {
  const url = c.req.query("url") ?? "";
  if (!url) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: "A url is required." } }, 400);
  }
  return c.json({ success: true, data: await previewFor(url) });
});
