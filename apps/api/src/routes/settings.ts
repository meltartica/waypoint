import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";

export const settingsRoutes = new Hono();

settingsRoutes.use("*", authMiddleware);

// Get user settings
settingsRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;

  const settings = await prisma.userSettings.findUnique({
    where: { userId },
  });

  return c.json({
    success: true,
    data: settings?.settings ?? {},
  });
});

// Update user settings
settingsRoutes.put("/", async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();

  const updated = await prisma.userSettings.upsert({
    where: { userId },
    update: { settings: body },
    create: { userId, settings: body },
  });

  return c.json({ success: true, data: updated.settings });
});

// Update partial settings
settingsRoutes.patch("/", async (c) => {
  const userId = c.get("userId") as string;
  const body = await c.req.json();

  const existing = await prisma.userSettings.findUnique({
    where: { userId },
  });

  const currentSettings = (existing?.settings as Record<string, any>) ?? {};
  const merged = { ...currentSettings, ...body };

  const updated = await prisma.userSettings.upsert({
    where: { userId },
    update: { settings: merged },
    create: { userId, settings: merged },
  });

  return c.json({ success: true, data: updated.settings });
});
