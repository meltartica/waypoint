import { Hono } from "hono";
import { z } from "zod";
import { authService } from "../services/auth.js";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";

export const authRoutes = new Hono();

const registerSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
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
    const tokens = await authService.register(parsed.data.email, parsed.data.password, parsed.data.name);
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

// GET /auth/me — current user profile
authRoutes.get("/me", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      role: { select: { id: true, name: true, label: true, permissions: true } },
    },
  });

  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found" } },
      404,
    );
  }

  // Permissions travel with the profile so the dashboard can hide what it cannot
  // do. This is a convenience, never the control: every route re-checks.
  return c.json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role?.name ?? "viewer",
      roleLabel: user.role?.label ?? "Viewer",
      permissions: user.role?.permissions ?? [],
    },
  });
});