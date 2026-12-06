/**
 * The credential sub-form for a REMOTE MCP server, and the rules that turn it into
 * a PATCH/CREATE field.
 *
 * Five shapes, because five is what remote servers actually ask for: a bearer
 * token, HTTP basic, a token under a custom scheme (`Token <value>`), a value sent
 * exactly as typed, and an arbitrary header map. OAuth is absent on purpose: it
 * needs protected-resource discovery, dynamic client registration, PKCE and a
 * redirect URI per origin, and half of that is a button that cannot work.
 *
 * The stored secret is never sent to the browser, so this form works by
 * DIFFERENCE: untouched means "keep what is stored" and the API is not told
 * anything. That is why every input starts empty even when a credential exists, and
 * why `touched` (not the field values) decides whether a payload is built.
 */
import { Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { McpServer } from "@/lib/mcp";

export type AuthMode = "none" | "oauth" | "bearer" | "basic" | "prefix" | "raw" | "headers";

export interface AuthFormState {
  mode: AuthMode;
  token: string;
  username: string;
  password: string;
  prefix: string;
  value: string;
  headersText: string;
  /** False until the operator changes ANY auth control; false means "keep stored". */
  touched: boolean;
}

export const EMPTY_AUTH: AuthFormState = {
  mode: "none",
  token: "",
  username: "",
  password: "",
  prefix: "",
  value: "",
  headersText: "",
  touched: false,
};

const LABELS: Record<AuthMode, string> = {
  none: "None",
  oauth: "OAuth sign-in",
  bearer: "Bearer token",
  basic: "Basic auth",
  prefix: "Custom prefix",
  raw: "As entered",
  headers: "Headers (JSON)",
};

/**
 * Seed the form from what the API is willing to say.
 *
 * The non-secret parts are pre-filled (username, scheme, header NAMES with empty
 * values) so a rename or a mode switch does not silently drop them, while the
 * secret fields stay blank.
 */
export function authFormFromServer(server: McpServer | null): AuthFormState {
  const info = server?.authInfo;
  if (!info) return EMPTY_AUTH;

  const headersText =
    info.mode === "headers" && info.headerNames.length
      ? `${JSON.stringify(Object.fromEntries(info.headerNames.map((n) => [n, ""])), null, 2)}`
      : "";

  return {
    ...EMPTY_AUTH,
    mode: info.mode,
    username: info.mode === "basic" ? (info.hint ?? "") : "",
    prefix: info.mode === "prefix" ? (info.hint ?? "") : "",
    headersText,
  };
}

/** The placeholder that says "something is stored, leave it blank to keep it". */
export function storedPlaceholder(server: McpServer | null, fallback: string): string {
  return server?.authInfo ? "Stored. Leave blank to keep." : fallback;
}

export type AuthPatchResult =
  | { ok: true; patch: Record<string, unknown> }
  | { ok: false; error: string };

function nonEmpty(...values: string[]): boolean {
  return values.every((v) => v.trim().length > 0);
}

/**
 * The `auth` field for a request body, or `{}` when nothing was touched.
 *
 * `{ auth: null }` is an instruction to forget the stored credential, which is why
 * "None" is a real value rather than an absence.
 */
export function authPatchFor(form: AuthFormState, server: McpServer | null): AuthPatchResult {
  if (!form.touched) return { ok: true, patch: {} };
  if (form.mode === "none") return { ok: true, patch: { auth: null } };
  /*
   * OAuth is never typed in: the token arrives from the provider's redirect, so the
   * only thing this form decides is that any credential it replaced must go. The
   * sign-in itself is a separate request.
   */
  if (form.mode === "oauth") return { ok: true, patch: { auth: null } };

  if (form.mode === "bearer") {
    if (!form.token.trim()) return { ok: false, error: "Enter the bearer token" };
    return { ok: true, patch: { auth: { mode: "bearer", token: form.token.trim() } } };
  }
  if (form.mode === "basic") {
    if (!nonEmpty(form.username, form.password))
      return { ok: false, error: "Basic auth needs a username and a password" };
    return {
      ok: true,
      patch: {
        auth: { mode: "basic", username: form.username.trim(), password: form.password },
      },
    };
  }
  if (form.mode === "prefix") {
    if (!nonEmpty(form.prefix, form.token))
      return { ok: false, error: "A custom prefix needs the scheme and the token" };
    return {
      ok: true,
      patch: { auth: { mode: "prefix", prefix: form.prefix.trim(), token: form.token.trim() } },
    };
  }
  if (form.mode === "raw") {
    if (!form.value.trim()) return { ok: false, error: "Enter the Authorization value" };
    return { ok: true, patch: { auth: { mode: "raw", value: form.value.trim() } } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(form.headersText || "{}");
  } catch {
    return { ok: false, error: "Headers must be valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Headers must be a JSON object" };
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return { ok: false, error: "Add at least one header" };
  for (const [name, value] of entries) {
    if (typeof value !== "string") return { ok: false, error: `Header ${name} must be a string` };
    // Blank values are the seeded redaction, not a header the operator wants sent.
    if (value === "" && server?.authInfo?.headerNames.includes(name))
      return { ok: false, error: `Re-enter the value for ${name}` };
  }
  return { ok: true, patch: { auth: { mode: "headers", headers: Object.fromEntries(entries) } } };
}

export function AuthFields({
  form,
  onChange,
  stored,
  oauth,
}: {
  form: AuthFormState;
  onChange: (patch: Partial<AuthFormState>) => void;
  /** The row being edited, for the stored placeholders. Null when creating. */
  stored: McpServer | null;
  /** The sign-in button for the OAuth mode; the dialog owns the mutation. */
  oauth: { label: string; busy: boolean; onClick: () => void };
}) {
  const placeholder = (fallback: string) => storedPlaceholder(stored, fallback);

  return (
    <div className="grid gap-2">
      <Label>Authentication</Label>
      <Select
        items={(Object.keys(LABELS) as AuthMode[]).map((mode) => ({
          value: mode,
          label: LABELS[mode],
        }))}
        value={form.mode}
        onValueChange={(v) => v && onChange({ mode: v as AuthMode, touched: true })}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(LABELS) as AuthMode[]).map((mode) => (
            <SelectItem key={mode} value={mode}>
              {LABELS[mode]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {form.mode === "oauth" ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            {stored?.authInfo?.mode === "oauth"
              ? `Connected via ${stored.authInfo.hint ?? "the provider"}`
              : "Sign in at the server's authorization server"}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={oauth.onClick}
            disabled={oauth.busy}
          >
            {oauth.busy && <Loader2Icon className="size-3.5 animate-spin" />}
            {oauth.label}
          </Button>
        </div>
      ) : null}

      {form.mode === "bearer" ? (
        <Input
          type="password"
          value={form.token}
          onChange={(e) => onChange({ token: e.target.value, touched: true })}
          placeholder={placeholder("Token")}
          aria-label="Bearer token"
          className="font-mono text-xs"
        />
      ) : null}

      {form.mode === "basic" ? (
        <div className="grid grid-cols-2 gap-2">
          <Input
            value={form.username}
            onChange={(e) => onChange({ username: e.target.value, touched: true })}
            placeholder={placeholder("Username")}
            aria-label="Username"
            className="font-mono text-xs"
          />
          <Input
            type="password"
            value={form.password}
            onChange={(e) => onChange({ password: e.target.value, touched: true })}
            placeholder={placeholder("Password")}
            aria-label="Password"
            className="font-mono text-xs"
          />
        </div>
      ) : null}

      {form.mode === "prefix" ? (
        <div className="grid grid-cols-[8rem_1fr] gap-2">
          <Input
            value={form.prefix}
            onChange={(e) => onChange({ prefix: e.target.value, touched: true })}
            placeholder={placeholder("Token")}
            aria-label="Authorization scheme"
            className="font-mono text-xs"
          />
          <Input
            type="password"
            value={form.token}
            onChange={(e) => onChange({ token: e.target.value, touched: true })}
            placeholder={placeholder("Value")}
            aria-label="Token"
            className="font-mono text-xs"
          />
        </div>
      ) : null}

      {form.mode === "raw" ? (
        <Input
          type="password"
          value={form.value}
          onChange={(e) => onChange({ value: e.target.value, touched: true })}
          placeholder={placeholder("Bearer 123 or any full header value")}
          aria-label="Authorization value"
          className="font-mono text-xs"
        />
      ) : null}

      {form.mode === "headers" ? (
        <textarea
          value={form.headersText}
          onChange={(e) => onChange({ headersText: e.target.value, touched: true })}
          placeholder={'{\n  "X-API-Key": "..."\n}'}
          aria-label="Headers JSON"
          rows={3}
          spellCheck={false}
          className="w-full rounded-md border bg-transparent px-3 py-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
        />
      ) : null}
    </div>
  );
}
