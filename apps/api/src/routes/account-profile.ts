/**
 * The caller's own profile read and update. Split out of account.ts so that file
 * stays under its modularity budget; both handlers act only on c.userId.
 */
import type { Context } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { USERNAME_MESSAGE, normalizeUsername } from "../services/user-profile.js";
import { userAvatar } from "../services/user-avatar.js";
import { describeSecondFactor } from "../services/second-factor.js";
import { isLocalPasswordHash } from "../services/auth.js";

const AVATAR_DATA_URI = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=\s]+$/i;

const updateProfileSchema = z
  .object({
    /**
     * Space-only names are rejected rather than trimmed to empty by the client.
     *
     * `.trim()` runs BEFORE `.min(1)`, so `"   "` fails here as `""` - the right
     * outcome, and it happens on the server where it cannot be skipped.
     */
    name: z.string().trim().min(1, "Enter a name.").max(64).optional(),
    username: z.string().trim().max(32).nullable().optional(),
    email: z.string().email("Enter a valid email address.").optional(),
    avatar: z.string().max(450_000).nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.username !== undefined ||
      value.email !== undefined ||
      value.avatar !== undefined,
    { message: "Nothing to update." },
  );

/** The caller's profile, as the Account page reads it. */
export async function getOwnProfile(c: Context) {
  const userId = c.get("userId");

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      avatar: true,
      email: true,
      name: true,
      createdAt: true,
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      twoFactorBackupCodes: true,
      role: { select: { name: true } },
    },
  });

  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found." } },
      404,
    );
  }

  const twoFactor = describeSecondFactor(user);

  return c.json({
    success: true,
    data: {
      id: user.id,
      username: user.username,
      avatar: userAvatar(user),
      avatarCustom: Boolean(user.avatar),
      email: user.email,
      name: user.name,
      role: user.role?.name ?? "viewer",
      createdAt: user.createdAt,
      twoFactorEnabled: user.twoFactorEnabled,
      /*
       * Derived from the hash PREFIX, not from the column being null.
       *
       * SSO accounts are created with `sso:<random>` in `password_hash`, because the
       * column is not nullable - so "has a hash" is true for exactly the accounts
       * that have no password, and the naive check reports the opposite. The prefix
       * test lives in `isLocalPasswordHash` so this rule exists once.
       */
      hasPassword: isLocalPasswordHash(user.passwordHash),
      twoFactorBackupCodesLeft: twoFactor.backupCodesLeft,
      twoFactorHasSecret: twoFactor.hasSecret,
    },
  });
}

export async function updateOwnProfile(c: Context) {
  const userId = c.get("userId");
  const parsed = updateProfileSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { name, email, username, avatar } = parsed.data;

  let handle: string | null | undefined = username;
  if (username !== undefined && username !== null) {
    handle = normalizeUsername(username);
    if (!handle) {
      return c.json(
        { success: false, error: { code: "USERNAME_INVALID", message: USERNAME_MESSAGE } },
        400,
      );
    }
  }
  if (avatar !== undefined && avatar !== null && !AVATAR_DATA_URI.test(avatar)) {
    return c.json(
      {
        success: false,
        error: { code: "AVATAR_INVALID", message: "Use a PNG, JPEG or WebP image." },
      },
      400,
    );
  }

  if (email) {
    const taken = await prisma.user.findFirst({
      where: { email, id: { not: userId } },
      select: { id: true },
    });
    if (taken) {
      return c.json(
        {
          success: false,
          error: { code: "EMAIL_TAKEN", message: "That email address is already in use." },
        },
        409,
      );
    }
  }

  if (typeof handle === "string") {
    const taken = await prisma.user.findFirst({
      where: { username: handle, id: { not: userId } },
      select: { id: true },
    });
    if (taken) {
      return c.json(
        {
          success: false,
          error: { code: "USERNAME_TAKEN", message: "That username is already in use." },
        },
        409,
      );
    }
  }

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(email !== undefined ? { email } : {}),
        ...(handle !== undefined ? { username: handle } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
      },
      select: { id: true, username: true, avatar: true, email: true, name: true, createdAt: true },
    });

    return c.json({
      success: true,
      data: { ...user, avatar: userAvatar(user), avatarCustom: Boolean(user.avatar) },
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      return c.json(
        {
          success: false,
          error: { code: "USERNAME_TAKEN", message: "That username or email is already in use." },
        },
        409,
      );
    }
    throw err;
  }
}
