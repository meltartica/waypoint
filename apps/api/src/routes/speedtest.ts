/**
 * Console connection speed test.
 *
 * Measures the path between the signed-in browser and this gateway only: there
 * is no model call, no provider credential and nothing stored. The 8 MB upload
 * body is read as a stream and discarded, never buffered or logged.
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { clientLocationFromHeaders } from "../middleware/request-metadata.js";
import { SPEEDTEST_UPLOAD_BYTES, cfEdgeFromRay } from "../services/speedtest.js";

export const speedtestRoutes = new Hono();
speedtestRoutes.use("*", authMiddleware);

speedtestRoutes.get("/meta", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({
    success: true,
    data: {
      edge: cfEdgeFromRay(c.req.header("cf-ray")),
      location: clientLocationFromHeaders(c.req.raw.headers),
    },
  });
});

speedtestRoutes.get("/ping", (c) => {
  c.header("Cache-Control", "no-store");
  return c.text("pong");
});

speedtestRoutes.post("/upload", async (c) => {
  const tooLarge = () =>
    c.json(
      {
        success: false,
        error: { code: "PAYLOAD_TOO_LARGE", message: "Upload exceeds 8 MB" },
      },
      413,
    );
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > SPEEDTEST_UPLOAD_BYTES) return tooLarge();

  const reader = c.req.raw.body?.getReader();
  if (!reader) return c.json({ success: true, data: { bytes: 0 } });
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > SPEEDTEST_UPLOAD_BYTES) {
      await reader.cancel().catch(() => {});
      return tooLarge();
    }
  }
  c.header("Cache-Control", "no-store");
  return c.json({ success: true, data: { bytes } });
});
