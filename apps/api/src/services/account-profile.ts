/**
 * The account write schemas that are not single-field.
 *
 * Two concerns, one file: the client-profile enum (whose vocabulary lives in another package)
 * and the bulk-create shape, which is large enough that leaving it in the route pushed the route
 * past its file budget - and it is a schema, not a handler.
 */

/**
 * Validating the one account field that is an ENUM owned by another package.
 *
 * `Account.clientProfile` is read on every request by every adapter, and its vocabulary lives in
 * `packages/adapters/src/client-profiles.ts`. A zod union of those ids would be a second list to
 * keep in step, so the write path asks the registry instead and stores `null` for anything it
 * does not recognise - an unknown value must never reach a column that decides how a request
 * identifies itself.
 */
import { z } from "zod";
import { isKnownClientProfile } from "@waypoint/adapters";

/** `undefined` leaves the field alone, `""` or an unknown id clears it, a known id stores. */
export function knownProfile(value: string | undefined | null): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return isKnownClientProfile(trimmed) ? trimmed : null;
}

export const bulkCreateSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("list"),
    accounts: z.array(
      z.object({
        provider: z.string().min(1),
        nickname: z.string().min(1),
        priority: z.number().int().min(1).optional(),
        apiKey: z.string().optional(),
        email: z.string().email().optional(),
        endpoint: z.string().optional(),
      }),
    ).min(1).max(500),
  }),
  z.object({
    mode: z.literal("template"),
    provider: z.string().min(1),
    count: z.number().int().min(1).max(500),
    nicknamePrefix: z.string().min(1).default("Account"),
    apiKey: z.string().optional(),
    priority: z.number().int().min(1).optional(),
    endpoint: z.string().optional(),
  }),
]);
