import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";

export const tokenRoutes = new Hono();

tokenRoutes.use("*", authMiddleware);

// Get token usage summary
tokenRoutes.get("/usage", async (c) => {
  const userId = c.get("userId") as string;
  const days = Number(c.req.query("days")) || 30;

  const since = new Date();
  since.setDate(since.getDate() - days);

  const logs = await prisma.tokenLog.findMany({
    where: { userId, timestamp: { gte: since } },
    orderBy: { timestamp: "desc" },
  });

  const totals = logs.reduce(
    (acc, log) => ({
      inputTokens: acc.inputTokens + log.inputTokens,
      outputTokens: acc.outputTokens + log.outputTokens,
      savedTokens: acc.savedTokens + log.savedTokens,
      cost: acc.cost + log.cost,
    }),
    { inputTokens: 0, outputTokens: 0, savedTokens: 0, cost: 0 },
  );

  return c.json({
    success: true,
    data: {
      period: `${days} days`,
      totals,
      logs: logs.slice(0, 100), // Latest 100 entries
    },
  });
});

// Get recent requests
tokenRoutes.get("/requests", async (c) => {
  const userId = c.get("userId") as string;
  const limit = Math.min(Number(c.req.query("limit")) || 50, 200);

  const requests = await prisma.request.findMany({
    where: { userId },
    orderBy: { timestamp: "desc" },
    take: limit,
  });

  return c.json({ success: true, data: requests });
});
