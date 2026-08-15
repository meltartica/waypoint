import { Hono } from "hono";
import { z } from "zod";
import { authService } from "../services/auth.js";
import { prisma } from "../services/prisma.js";

export const authRoutes = new Hono();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// One-time setup: registration is only allowed while no account exists yet.
authRoutes.get("/setup", async (c) => {
  const users = await prisma.user.count();
  return c.json({ success: true, data: { needsSetup: users === 0 } });
});

authRoutes.post("/register", async (c) => {
  const existing = await prisma.user.count();
  if (existing > 0) {
    return c.json(
      {
        success: false,
        error: { code: "REGISTRATION_DISABLED", message: "An account already exists. Sign in instead." },
      },
      403,
    );
  }

  const body = await c.req.json();
  const parsed = registerSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    const tokens = await authService.register(parsed.data.email, parsed.data.password);
    return c.json({ success: true, data: tokens });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "REGISTRATION_FAILED", message: err.message } },
      400,
    );
  }
});

authRoutes.post("/login", async (c) => {
  const body = await c.req.json();
  const parsed = loginSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    const tokens = await authService.login(parsed.data.email, parsed.data.password);
    return c.json({ success: true, data: tokens });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "LOGIN_FAILED", message: err.message } },
      401,
    );
  }
});
