/**
 * Speed test page: latency summary math/formatting and its route/sidebar wiring.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  formatLatencyMs,
  formatUploadDuration,
  SPEEDTEST_UPLOAD_BYTES,
  summarizeLatency,
  uploadSpeedMBps,
} from "../src/lib/speedtest";

describe("speed test helpers", () => {
  test("summarizes median, minimum and maximum latency", () => {
    expect(summarizeLatency([349.4, 367.8, 341.2, 355.0, 349.4])).toEqual({
      medianMs: 349.4,
      minMs: 341.2,
      maxMs: 367.8,
    });
    expect(summarizeLatency([100, 300])).toEqual({ medianMs: 200, minMs: 100, maxMs: 300 });
    expect(summarizeLatency([Number.NaN, 42])).toEqual({ medianMs: 42, minMs: 42, maxMs: 42 });
    expect(() => summarizeLatency([])).toThrow();
    expect(() => summarizeLatency([Number.NaN])).toThrow();
  });

  test("formats latency, upload duration and speed", () => {
    expect(SPEEDTEST_UPLOAD_BYTES).toBe(8 * 1024 * 1024);
    expect(formatLatencyMs(349.42)).toBe("349.4 ms");
    expect(formatUploadDuration(3190)).toBe("3.19 s");
    expect(formatUploadDuration(1000)).toBe("1.00 s");
    expect(formatUploadDuration(450)).toBe("450 ms");
    expect(uploadSpeedMBps(SPEEDTEST_UPLOAD_BYTES, 2000)).toBe(4);
    expect(uploadSpeedMBps(SPEEDTEST_UPLOAD_BYTES, 0)).toBe(0);
    expect(uploadSpeedMBps(0, 1000)).toBe(0);
  });
});

describe("speed test page wiring", () => {
  const page = readFileSync("apps/web/src/pages/SpeedTest.tsx", "utf8");
  const app = readFileSync("apps/web/src/console-app.tsx", "utf8");
  const sidebar = readFileSync("apps/web/src/components/app-sidebar.tsx", "utf8");
  const layout = readFileSync("apps/web/src/components/console-layout.tsx", "utf8");
  const shell = readFileSync("apps/web/src/components/app-loading-skeleton.tsx", "utf8");

  test("route, page title, sidebar entry and skeleton exist", () => {
    expect(app).toContain('path="speed-test"');
    expect(app).toContain('import("./pages/SpeedTest")');
    expect(sidebar).toContain('url: "/speed-test"');
    expect(sidebar).toContain('title: "Speed Test"');
    expect(layout).toContain('"/speed-test": "Speed Test"');
    expect(shell).toContain('path === "/speed-test"');
    expect(shell).toContain("SpeedTestSkeleton");
  });

  test("page runs warm-up + 5 timed pings + 8 MB upload and reports edge metadata", () => {
    expect(page).toContain('/speedtest/ping');
    expect(page).toContain('/speedtest/upload');
    expect(page).toContain('/speedtest/meta');
    expect(page).toContain("const TIMED_REQUESTS = 5");
    expect(page).toContain("new Uint8Array(SPEEDTEST_UPLOAD_BYTES)");
    expect(page).toContain("Inspired by the Speed Test in OpenCode");
    expect(page).toContain("timeout: 120_000");
    expect(page).toContain('role="alert"');
    expect(page).toContain("Cloudflare entry");
    expect(page).toContain("Approximate IP location");
    expect(page).toContain('"Run again"');
    expect(page).not.toContain("Request latency may add to the time before a response starts.");
    expect(page).not.toContain("Large prompts or requests with images or media may take longer to start.");
    expect(page).not.toContain("—");
    expect(page).not.toContain('title="Speed test"');
    expect(page).not.toContain("Test your connection to Waypoint, not model speed.");
    expect(page).not.toContain("mx-auto w-full max-w-2xl");
  });
});
