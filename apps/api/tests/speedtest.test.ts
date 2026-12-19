/**
 * Connection speed test: pure edge parsing and the guarded, no-audit upload route.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cfEdgeFromRay, SPEEDTEST_UPLOAD_BYTES } from "../src/services/speedtest.js";

const route = readFileSync("apps/api/src/routes/speedtest.ts", "utf8");
const index = readFileSync("apps/api/src/index.ts", "utf8");
const audit = readFileSync("apps/api/src/services/audit.ts", "utf8");

describe("speed test", () => {
  test("parses the Cloudflare colo from cf-ray", () => {
    expect(cfEdgeFromRay("8a1b2c3d4e5f6a7b-SIN")).toBe("SIN");
    expect(cfEdgeFromRay("8a1b2c3d4e5f6a7b-mnl")).toBe("MNL");
    expect(cfEdgeFromRay("not-a-ray")).toBeNull();
    expect(cfEdgeFromRay("")).toBeNull();
    expect(cfEdgeFromRay(null)).toBeNull();
  });

  test("upload is authenticated, bounded to 8 MB and streamed without storage", () => {
    expect(SPEEDTEST_UPLOAD_BYTES).toBe(8 * 1024 * 1024);
    expect(route).toContain("speedtestRoutes.use(\"*\", authMiddleware)");
    expect(route).toContain("SPEEDTEST_UPLOAD_BYTES");
    expect(route).toContain("getReader()");
    expect(route).toContain("PAYLOAD_TOO_LARGE");
    expect(route).toContain("cf-ray");
    expect(route).toContain("clientLocationFromHeaders");
    expect(route).toContain("Cache-Control");
    expect(route).toContain("no-store");
    expect(route).toContain('speedtestRoutes.get("/ping"');
    expect(route).toContain('speedtestRoutes.get("/meta"');
    expect(route).toContain('speedtestRoutes.post("/upload"');
    expect(route).not.toContain("prisma");
    expect(route).not.toContain("request.log");
    expect(index).toContain('app.route("/speedtest", speedtestRoutes)');
    expect(audit).toContain('path.startsWith("/speedtest")');
  });
});
