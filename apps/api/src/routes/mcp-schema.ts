/**
 * The shape of an MCP server AT THIS BOUNDARY: what a request may send, and what
 * the health checker is handed.
 *
 * Extracted from `routes/mcp.ts` because that file is over the module budget and
 * its allowlist entry records the direction of travel (`→ mcp/{crud,public-rpc,
 * probe}.ts`). Validation is the part with no coupling to Hono: a schema, a slug
 * rule and a row projection, none of which need a `Context`.
 *
 * Both routes validate with the SAME `serverSchema`. They used to disagree: PATCH
 * checked only the slug, so an edit could write a blank name or a transport the
 * create path rejects.
 */
import { z } from "zod";
import type { McpServerRecord } from "../services/mcp.js";
import { authHeaderProblem, describeAuth, type McpAuth } from "../services/mcp-auth.js";

/**
 * The row as the health checker and the model gateway see it.
 *
 * Explicit rather than a spread, so adding a column to the table cannot silently
 * hand a new field to a process spawn.
 */
export const toRecord = (row: any): McpServerRecord => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  transport: row.transport,
  command: row.command,
  args: row.args,
  env: row.env,
  url: row.url,
  enabled: row.enabled,
  invocable: row.invocable,
  auth: row.auth,
});

/** Lowercase, url-safe, no leading/trailing dashes. */
export const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "Use lowercase letters, numbers and dashes only");

export const authSchema = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal("bearer"), token: z.string().min(1).max(4096) }),
    z.object({
      mode: z.literal("basic"),
      username: z.string().min(1).max(200),
      password: z.string().min(1).max(4096),
    }),
    z.object({
      mode: z.literal("prefix"),
      prefix: z.string().min(1).max(40),
      token: z.string().min(1).max(4096),
    }),
    z.object({ mode: z.literal("raw"), value: z.string().min(1).max(4096) }),
    z.object({
      mode: z.literal("headers"),
      headers: z.record(z.string().min(1).max(100), z.string().max(4096)),
    }),
  ])
  .refine((auth) => authHeaderProblem(auth as McpAuth) === null, {
    message: "A header name must be a token and a value may not contain CR or LF",
  });

/**
 * The row as the dashboard may see it.
 *
 * `auth` is REPLACED by a summary rather than omitted: the client needs the mode
 * and the non-secret hint to populate an edit form, and must never receive the
 * token itself, or `mcp.view` becomes a credential reader.
 */
export function publicServer(row: any, stale?: boolean) {
  const { auth, ...rest } = row;
  return {
    ...rest,
    authInfo: describeAuth(auth),
    endpoint: `/mcp/${row.slug}`,
    ...(stale === undefined ? {} : { stale }),
  };
}

export const serverSchema = z.object({
  name: z.string().min(1).max(100),
  slug: slugSchema,
  transport: z.enum(["stdio", "http"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().optional(),
  /**
   * Credentials for a REMOTE server. Absent means "keep what is stored" on a PATCH
   * and "no credentials" on a create; explicit `null` clears them.
   */
  auth: authSchema.nullable().optional(),
  enabled: z.boolean().default(true),
  /**
   * Whether a MODEL may call this server during a chat request.
   *
   * Defaults to false on create. Registration and model-invocation are separate
   * decisions: a server added for an external MCP client must not silently become
   * callable by a model, which for a stdio server means a model's choice spawns a
   * local process with this API's privileges.
   */
  invocable: z.boolean().default(false),
});

/**
 * The problem with a submitted credential, or null.
 *
 * One function for both write paths, because they must agree: the create route
 * validates the whole body with `serverSchema` and the patch route validates the
 * credential on its own, and a rule that lives in only one of them is how the two
 * paths drifted apart before.
 */
export function authProblem(auth: unknown, transport: string): string | null {
  if (auth == null) return null;
  if (transport !== "http") return "Credentials only apply to a remote (http) server";
  const check = authSchema.safeParse(auth);
  return check.success ? null : check.error.message;
}
