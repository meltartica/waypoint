import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { TerseCompressor } from "@waypoint/adapters";

export const compressRoutes = new Hono();

// POST /v1/compress — test compression on arbitrary text
compressRoutes.post("/compress", authMiddleware, async (c) => {
  const body = await c.req.json();

  const schema = z.object({
    text: z.string().min(1),
    mode: z.enum(["off", "on"]).default("on"),
    level: z.enum(["lite", "full", "ultra"]).default("full"),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    if (parsed.data.mode === "on") {
      const compressor = new TerseCompressor(parsed.data.level);
      const result = compressor.compress(parsed.data.text);

      return c.json({
        success: true,
        data: {
          detection: {
            type: "prose",
            command: "terse",
            confidence: 1,
            category: "prose",
            matchedPatterns: [],
          },
          text: result.compressed,
          compressed: result.compressed !== parsed.data.text,
          originalTokens: Math.ceil(parsed.data.text.length / 4),
          compressedTokens: Math.ceil(result.compressed.length / 4),
          techniquesUsed: result.bypassed ? [] : ["terse"],
          rulesApplied: result.bypassed ? [] : ["terse:compress"],
        },
      });
    }

    return c.json({
      success: true,
      data: {
        detection: { type: "none", command: "off", confidence: 0, category: "none", matchedPatterns: [] },
        text: parsed.data.text,
        compressed: false,
        originalTokens: Math.ceil(parsed.data.text.length / 4),
        compressedTokens: Math.ceil(parsed.data.text.length / 4),
        techniquesUsed: [],
        rulesApplied: [],
      },
    });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "COMPRESS_ERROR", message: err.message } },
      500,
    );
  }
});
