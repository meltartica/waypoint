import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { decrypt, decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";

export const personalizationRoutes = new Hono();

personalizationRoutes.use("*", authMiddleware);

/*
 * Everything a person has told the model about themselves.
 *
 * One row per user, holding CIPHERTEXT (see personal-crypto.ts for the threat
 * model). The row is created lazily on first save rather than at signup, so an
 * account that never opens this page has no row and no key material.
 *
 * The tone is stored as a PRESET ID, not a sentence. A preset is a promise the
 * app can keep: the sentence can be reworded, translated, or improved without
 * rewriting what every user already saved, and switching to a different preset
 * is a single value rather than a text edit the person has to perform by hand.
 */

/* The presets, in the order the UI lists them. Ids must stay stable: they are stored. */
export const TONE_PRESETS = [
  { id: "default", label: "Default", hint: "Preset style and tone" },
  { id: "professional", label: "Professional", hint: "Polished and precise" },
  { id: "friendly", label: "Friendly", hint: "Warm and chatty" },
  { id: "candid", label: "Candid", hint: "Direct and encouraging" },
  { id: "quirky", label: "Quirky", hint: "Playful and imaginative" },
  { id: "efficient", label: "Efficient", hint: "Concise and plain" },
  { id: "cynical", label: "Cynical", hint: "Critical and sarcastic" },
] as const;

/*
 * The sentence each preset contributes to the prompt. Kept OUT of the database
 * on purpose: these are the app's own words, not the person's, so they are not
 * personal data, do not need encrypting, and can be edited without touching a
 * single row.
 */
const TONE_LINES: Record<string, string> = {
  professional: "Write in a professional register: polished, precise, and free of filler.",
  friendly: "Write in a warm, conversational register. Be approachable and chatty without padding.",
  candid: "Be candid and direct. Say what you actually think, including when the answer is unflattering.",
  quirky: "Be playful and imaginative. A little wit is welcome as long as the answer stays correct.",
  efficient: "Be as concise as the answer allows. Plain language, no preamble, no restating the question.",
  cynical: "Take a critical, skeptical tone. Point out where something is oversold or unlikely to work.",
};

const toneIds = TONE_PRESETS.map((p) => p.id) as [string, ...string[]];

const saveSchema = z.object({
  customInstructions: z.string().max(8000).nullable().optional(),
  nickname: z.string().max(120).nullable().optional(),
  occupation: z.string().max(200).nullable().optional(),
  moreInfo: z.string().max(4000).nullable().optional(),
  tone: z.enum(toneIds).optional(),
  enabled: z.boolean().optional(),
  autoCapture: z.boolean().optional(),
});

/*
 * Shape a row for the client. Decryption is best-effort on read (`decryptSafe`):
 * one row that cannot be decrypted - a key that was rotated, a value written by
 * a different instance - must not take down the whole page and leave the person
 * unable to fix it. It reads as unset, they retype it, and the next save
 * rewrites it under the current key.
 */
function shape(row: {
  customInstructions: string | null;
  nickname: string | null;
  occupation: string | null;
  moreInfo: string | null;
  tone: string | null;
  enabled: boolean;
  autoCapture: boolean;
  updatedAt: Date;
} | null) {
  if (!row) {
    return {
      customInstructions: null,
      nickname: null,
      occupation: null,
      moreInfo: null,
      tone: "default",
      enabled: true,
      autoCapture: false,
      updatedAt: null,
      encryptionAvailable: encryptionAvailable(),
    };
  }

  return {
    customInstructions: decryptSafe(row.customInstructions),
    nickname: decryptSafe(row.nickname),
    occupation: decryptSafe(row.occupation),
    moreInfo: decryptSafe(row.moreInfo),
    tone: row.tone ?? "default",
    enabled: row.enabled,
    autoCapture: row.autoCapture,
    updatedAt: row.updatedAt,
    encryptionAvailable: encryptionAvailable(),
  };
}

/* The presets are the server's vocabulary, so the client never hardcodes them. */
personalizationRoutes.get("/tones", (c) =>
  c.json({ success: true, data: TONE_PRESETS }),
);

personalizationRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;

  const row = await prisma.userPersonalization.findUnique({ where: { userId } });

  return c.json({ success: true, data: shape(row) });
});

personalizationRoutes.put("/", async (c) => {
  const userId = c.get("userId") as string;

  /*
   * Fail closed. Writing this row without a key would mean storing personal
   * text in the clear while the UI still claims it is encrypted - the person has
   * no way to tell, and the row looks identical to a properly encrypted one. A
   * loud refusal is the only honest answer.
   */
  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Personalization cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = saveSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  /*
   * `undefined` leaves a field alone, `null` clears it. Collapsing the two would
   * make it impossible to remove a nickname without also rewriting the other
   * four fields, which is exactly the bug the conversations PATCH avoids the
   * same way.
   */
  const data: Record<string, unknown> = {};
  const b = parsed.data;

  if (b.customInstructions !== undefined) {
    data.customInstructions = encrypt(b.customInstructions);
  }
  if (b.nickname !== undefined) data.nickname = encrypt(b.nickname);
  if (b.occupation !== undefined) data.occupation = encrypt(b.occupation);
  if (b.moreInfo !== undefined) data.moreInfo = encrypt(b.moreInfo);
  if (b.tone !== undefined) data.tone = b.tone;
  if (b.enabled !== undefined) data.enabled = b.enabled;
  if (b.autoCapture !== undefined) data.autoCapture = b.autoCapture;

  const row = await prisma.userPersonalization.upsert({
    where: { userId },
    update: data,
    create: {
      userId,
      customInstructions: encrypt(b.customInstructions ?? null),
      nickname: encrypt(b.nickname ?? null),
      occupation: encrypt(b.occupation ?? null),
      moreInfo: encrypt(b.moreInfo ?? null),
      tone: b.tone ?? "default",
      enabled: b.enabled ?? true,
      autoCapture: b.autoCapture ?? false,
    },
  });

  return c.json({ success: true, data: shape(row) });
});

personalizationRoutes.delete("/", async (c) => {
  const userId = c.get("userId") as string;

  await prisma.userPersonalization.deleteMany({ where: { userId } });

  return c.json({ success: true });
});

/*
 * The prompt fragment this row contributes.
 *
 * Exported for the chat route: the loader below is the only thing that should
 * ever turn a row into prompt text, and keeping it beside the schema that
 * defines the fields is what stops the two drifting apart. Importing a router
 * module for a helper is safe — a Hono instance only registers middleware on
 * the paths it is mounted at, so `chat.ts` does not inherit `authMiddleware`
 * by reading this function.
 */
export function personalizationBlock(row: {
  customInstructions: string | null;
  nickname: string | null;
  occupation: string | null;
  moreInfo: string | null;
  tone: string | null;
  enabled: boolean;
} | null): string | null {
  if (!row || !row.enabled) return null;

  const parts: string[] = [];

  /*
   * Who the person is, stated as fact rather than as an instruction to the
   * model about itself. "The user's nickname is Win" survives paraphrase;
   * "Always call the user Win" turns into a rule the model may decide to
   * mention, which is a worse answer.
   */
  const about: string[] = [];
  const nickname = decryptSafe(row.nickname);
  const occupation = decryptSafe(row.occupation);
  const moreInfo = decryptSafe(row.moreInfo);

  if (nickname) about.push(`Their preferred name is ${nickname}.`);
  if (occupation) about.push(`Their occupation is ${occupation}.`);
  if (moreInfo) about.push(`Additional context they shared about themselves: ${moreInfo}`);

  if (about.length > 0) {
    parts.push(
      `You are speaking with one specific person. ${about.join(" ")} Use this to make your answers more relevant; do not recite it back to them.`,
    );
  }

  const instructions = decryptSafe(row.customInstructions);
  if (instructions) parts.push(instructions);

  const tone = row.tone && row.tone !== "default" ? TONE_LINES[row.tone] : undefined;
  if (tone) parts.push(tone);

  return parts.length > 0 ? parts.join("\n\n") : null;
}

/*
 * Read the row and turn it into the prompt fragment, in one call, so the chat
 * route has no way to read the row and forget to decrypt it.
 */
export async function loadPersonalizationBlock(userId: string): Promise<string | null> {
  const row = await prisma.userPersonalization.findUnique({ where: { userId } });
  if (!row) return null;
  try {
    return personalizationBlock(row);
  } catch {
    /*
     * A row that will not decrypt disables personalization for this turn rather
     * than failing the request: the person asked a question, and losing the
     * answer because a nickname went unreadable is the worse outcome.
     */
    return null;
  }
}

/*
 * Whether the person's personalization master switch is on.
 *
 * Separate from `loadPersonalizationBlock`, which returns null BOTH when the
 * switch is off and when there is simply nothing filled in — a distinction the
 * chat route needs, because this switch governs memory, knowledge, quick answers
 * and skills too, not only this row.
 *
 * An absent row means ON: the switch exists so personalization can be turned
 * off, and an account that has never set anything has nothing to turn off. A
 * failed read means OFF, because the alternative is injecting whatever a broken
 * query happened to return.
 */
export async function personalizationEnabled(userId: string): Promise<boolean> {
  try {
    const row = await prisma.userPersonalization.findUnique({
      where: { userId },
      select: { enabled: true },
    });
    return row?.enabled ?? true;
  } catch {
    return false;
  }
}

/* Exported for tests and for the composer, which shows the block it will send. */
export { decrypt as decryptPersonalization, encrypt as encryptPersonalization };