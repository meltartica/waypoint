import { Hono } from "hono";
import { buildModelCatalog } from "../services/model-catalog.js";

export const modelsRoutes = new Hono();

// GET /v1/models — OpenAI-compatible model listing.
//
// Public by design: it advertises the models the gateway can route, which is the
// same set for every caller. Each entry's `id` is the exact string to pass back
// to /v1/chat/completions. Built from the shared catalog so every protocol's
// listing surface agrees.
modelsRoutes.get("/models", async (c) => {
  const data = await buildModelCatalog();
  return c.json({ object: "list", data });
});
