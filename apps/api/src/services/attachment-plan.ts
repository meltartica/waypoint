/**
 * Decide how each attachment reaches the model.
 *
 * The gateway sits in front of providers with wildly different abilities, and the
 * same attachment has to work across all of them. Sending an image to a text-only
 * model is an outright rejection, and silently DROPPING it is worse: the model
 * answers as if the user attached nothing, with no hint that anything was lost.
 *
 * So there are three outcomes per attachment, and the third is what makes this
 * honest:
 *   1. `native`    — the model accepts this kind, send the bytes.
 *   2. `text`      — extracted text is enough (all non-image files).
 *   3. `describe`  — the model cannot see images, so a vision model describes it.
 *
 * When none apply, the attachment is reported as SKIPPED rather than dropped, so
 * the user learns why instead of wondering whether the model ignored them.
 */
import { prisma } from "./prisma.js";
import { attachmentsToPrompt, type IngestedAttachment } from "./attachments.js";

/** How the bytes will be delivered. */
export type Delivery = "native" | "text" | "describe" | "skipped";

export interface AttachmentPlan {
  attachment: IngestedAttachment;
  delivery: Delivery;
  /** Populated for `describe`: the vision model's reading of the image. */
  description?: string;
  /** Why it could not be delivered, for the skipped case. */
  reason?: string;
}

/**
 * Read the catalog's capability record for a model.
 *
 * models.dev stores the whole provider object in `ModelPrice.config`, including
 * `modalities.input` and an `attachment` flag, so capability questions are
 * answered from data rather than a hardcoded list of model names that would be
 * stale within a week.
 */
export async function modelCapabilities(
  provider: string,
  model: string,
): Promise<{ acceptsImages: boolean; acceptsFiles: boolean }> {
  const row = await prisma.modelPrice.findFirst({
    where: { provider, model },
    select: { config: true },
  });

  const config = (row?.config ?? null) as any;
  const inputModalities: string[] = config?.modalities?.input ?? [];

  return {
    acceptsImages: inputModalities.includes("image"),
    /*
     * Only an explicit `attachment: false` disqualifies. Absent means the catalog
     * has no opinion, and treating "unknown" as "cannot attach" would deny file
     * support to every model the snapshot does not describe — the same mistake
     * that would empty the model listing if it were used there.
     */
    acceptsFiles: config?.attachment !== false,
  };
}

/**
 * Describe an image using a model that CAN see it.
 *
 * This is the fallback that makes images work on text-only models. The
 * description is deliberately framed as an observation task rather than "look at
 * this" — a vision model asked to be helpful starts answering the user's implied
 * question instead of reporting what is in the picture, and the answer is then
 * written from a summary of a summary.
 */
const VISION_PROMPT =
  "Describe this image precisely and completely for someone who cannot see it. " +
  "Report all visible text verbatim, then diagrams, layout, and any notable " +
  "details. Do not answer questions about it; only describe it.";

/**
 * Find an account whose model can accept images.
 *
 * Deliberately narrow: this is a support call, so it must not consume the user's
 * chosen model, and it must pick something that genuinely takes image input.
 */
export async function describeImage(
  imageBase64: string,
  mimeType: string,
  visionModel: { provider: string; model: string },
  callAdapter: (args: {
    provider: string;
    model: string;
    messages: any[];
    /**
     * The caller's abort signal, forwarded to the vision call.
     *
     * This is gateway overhead on the caller's behalf, so it must stop when the
     * caller does — otherwise a user who cancels a request with an image attached
     * still pays for the description that was being generated for it.
     */
    signal?: AbortSignal;
  }) => Promise<{ text: string }>,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const result = await callAdapter({
      provider: visionModel.provider,
      model: visionModel.model,
      signal,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: VISION_PROMPT },
            { type: "image", mimeType, data: imageBase64 },
          ],
        },
      ],
    });
    const text = String(result.text ?? "").trim();
    return text || null;
  } catch {
    // A failed description must not fail the request — the caller degrades to
    // "skipped" and says so. Losing the image is bad; losing the whole reply is worse.
    return null;
  }
}

/**
 * Build the prompt block for attachments that arrive as TEXT.
 *
 * `plan` is consulted so a skipped image is named here rather than vanishing.
 */
export function textPromptFor(plans: AttachmentPlan[]): string {
  const deliverable = plans.filter((p) => p.delivery === "text" || p.delivery === "describe");
  const skipped = plans.filter((p) => p.delivery === "skipped");

  const blocks: string[] = [];

  const fileText = attachmentsToPrompt(deliverable.map((p) => p.attachment));
  if (fileText) blocks.push(fileText);

  // Described images become text too, clearly marked so the model knows it is
  // reading a description rather than the image itself.
  for (const p of deliverable) {
    if (p.delivery === "describe" && p.description) {
      blocks.push(`[Image: ${p.attachment.name}]\n<<<IMAGE_DESCRIPTION\n${p.description}\nIMAGE_DESCRIPTION>>>`);
    }
  }

  if (skipped.length > 0) {
    const lines = skipped.map((p) => `- ${p.attachment.name}: ${p.reason}`);
    blocks.push(
      "The user also attached the following, which could NOT be read. Tell them " +
        "plainly that these were not included rather than guessing at their " +
        "contents:\n" +
        lines.join("\n"),
    );
  }

  return blocks.join("\n\n");
}
