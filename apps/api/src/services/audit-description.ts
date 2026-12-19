/**
 * Human descriptions and date windows for the audit trail.
 *
 * The middleware records coarse entries when a handler described nothing; this
 * module turns their method and path into a readable target type, action and
 * label, and upgrades legacy stored labels (`POST /conversations`) on read.
 * It also owns the audit date-range boundaries used by the query routes.
 */
import { providerSpec } from "@waypoint/adapters";

export type AuditTargetType =
  | "role"
  | "user"
  | "gateway_key"
  | "account"
  | "routing"
  | "budget"
  | "provider_config"
  | "webhook"
  | "mcp"
  | "request"
  | "conversation"
  | "message"
  | "conversation_folder"
  | "conversation_run"
  | "model"
  | "provider"
  | "plugin"
  | "personalization"
  | "memory"
  | "knowledge"
  | "skill"
  | "quick_answer"
  | "scheduled_task"
  | "file"
  | "tenant"
  | "settings";

/** The target type implied by the path, for the coarse fallback entry. */
export function targetTypeForPath(path: string): AuditTargetType {
  if (path.startsWith("/users/roles")) return "role";
  if (path.startsWith("/users")) return "user";
  if (path.includes("gateway-keys")) return "gateway_key";
  if (path.startsWith("/accounts")) return "account";
  if (path.startsWith("/system/routing")) return "routing";
  if (path.includes("budget")) return "budget";
  if (path.includes("/config")) return "provider_config";
  if (path.startsWith("/webhooks")) return "webhook";
  if (path.startsWith("/mcp")) return "mcp";
  if (path.startsWith("/conversations")) return "conversation";
  if (path.startsWith("/providers") || path.startsWith("/oauth")) return "provider";
  if (path.startsWith("/models")) return "model";
  if (path.startsWith("/plugins")) return "plugin";
  if (path.startsWith("/settings")) return "settings";
  return "request";
}

const METHOD_ACTION: Record<string, string> = {
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

function titleWords(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function providerTitle(id: string): string {
  return providerSpec(id)?.label ?? titleWords(id);
}

export interface CoarseMutationDescription {
  targetType: AuditTargetType;
  targetId: string | null;
  targetLabel: string;
  action: string;
}

/**
 * Describe a mutating request that no handler described itself, so the fallback
 * entry says what changed instead of exposing an HTTP method and a raw path.
 */
export function describeCoarseMutation(methodRaw: string, pathRaw: string): CoarseMutationDescription {
  const method = methodRaw.toUpperCase();
  const path = pathRaw.split("?")[0] || "/";
  const seg = path.split("/").filter(Boolean);
  const [root, second, third, fourth, fifth] = seg;
  const baseAction = METHOD_ACTION[method] ?? method.toLowerCase();
  const make = (
    targetType: AuditTargetType,
    targetLabel: string,
    action = baseAction,
    targetId: string | null = null,
  ): CoarseMutationDescription => ({ targetType, targetId, targetLabel, action });

  if (root === "conversations") {
    if (second === "folders") {
      const label = method === "POST" && !third ? "New conversation folder" : "Conversation folder";
      return make("conversation_folder", label, baseAction, third ?? null);
    }
    if (second && third === "messages") {
      if (fourth) {
        const action =
          method === "PATCH" || method === "PUT"
            ? "update"
            : method === "DELETE"
              ? "delete"
              : "send";
        return make("message", "Message in conversation", action, fourth);
      }
      return make("message", "Message in conversation", "send", second);
    }
    if (second && third === "runs") {
      if (fourth && fifth === "cancel") {
        return make("conversation_run", "Conversation run", "cancel", fourth);
      }
      return make("conversation_run", "Conversation run", "run", second);
    }
    if (second) return make("conversation", "Conversation", baseAction, second);
    if (method === "POST") return make("conversation", "New conversation");
  }

  if (root === "providers" && second) {
    const provider = providerTitle(second);
    if (third === "models" && fourth === "sync") {
      return make("provider", `Models for ${provider}`, "sync", second);
    }
    if (third === "models" && fourth === "test") {
      return make("provider", `Models for ${provider}`, "test", second);
    }
    return make("provider", provider, baseAction, second);
  }

  if (root === "oauth" && second) {
    const provider = providerTitle(second);
    if (third === "account" && fourth === "start") {
      return make("account", `Sign-in for ${provider}`, "start", second);
    }
    if (third === "account" && fourth === "poll") {
      return make("account", `Sign-in for ${provider}`, "check", second);
    }
    return make("account", `Sign-in for ${provider}`, baseAction, second);
  }

  if (root === "models") {
    if (second === "toggle") return make("model", "Model visibility", "toggle");
    if (second === "bulk-toggle") return make("model", "Multiple models", "toggle");
    return make("model", "Model visibility", baseAction, second ?? null);
  }

  if (root === "account") {
    if (!second) return make("account", "Profile", "update");
    if (second === "password") return make("account", "Password", "change");
    if (second === "2fa") {
      if (third === "setup") return make("account", "Two-factor setup", "setup");
      if (third === "enable") return make("account", "Two-factor authentication", "enable");
      if (third === "disable") return make("account", "Two-factor authentication", "disable");
      return make("account", "Two-factor authentication", baseAction);
    }
    if (second === "sessions") {
      return make("account", third ? "Session" : "Other sessions", "revoke", third ?? null);
    }
    return make("account", titleWords(second), baseAction);
  }

  if (root === "webhooks") {
    if (second && third === "test") return make("webhook", "Webhook", "test", second);
    if (method === "POST" && !second) return make("webhook", "New webhook");
    return make("webhook", "Webhook", baseAction, second ?? null);
  }

  if (root === "mcp") {
    if (second === "check-all") return make("mcp", "All MCP servers", "check");
    if (second && third === "probe") return make("mcp", "MCP server", "probe", second);
    if (method === "POST" && !second) return make("mcp", "New MCP server");
    return make("mcp", "MCP server", baseAction, second ?? null);
  }

  if (root === "plugins") {
    if (second && third === "install") return make("plugin", "Plugin", "install", second);
    if (method === "POST" && !second) return make("plugin", "New plugin");
    return make("plugin", "Plugin", baseAction, second ?? null);
  }

  if (root === "personalization") {
    return make("personalization", "Personalization", method === "DELETE" ? "reset" : "update");
  }
  if (root === "memories") {
    const label = method === "POST" && !second ? "New memory" : "Memory";
    return make("memory", label, baseAction, second ?? null);
  }
  if (root === "knowledge") {
    const label = method === "POST" && !second ? "New knowledge entry" : "Knowledge entry";
    return make("knowledge", label, baseAction, second ?? null);
  }
  if (root === "skills") {
    const label = method === "POST" && !second ? "New skill" : "Skill";
    return make("skill", label, baseAction, second ?? null);
  }
  if (root === "quick-answers") {
    const label = method === "POST" && !second ? "New quick answer" : "Quick answer";
    return make("quick_answer", label, baseAction, second ?? null);
  }
  if (root === "scheduled-tasks") {
    const label = method === "POST" && !second ? "New scheduled task" : "Scheduled task";
    return make("scheduled_task", label, baseAction, second ?? null);
  }
  if (root === "v1" && second === "files") {
    if (method === "POST") return make("file", "File upload", "upload");
    return make("file", "File", baseAction, third ?? null);
  }

  if (root === "settings") return make("settings", "Settings", baseAction);
  if (root === "users") {
    if (path.startsWith("/users/roles")) return make("role", "Role", baseAction, third ?? null);
    return make("user", "User", baseAction, second ?? null);
  }
  if (root === "tenants") return make("tenant", "Tenant", baseAction, second ?? null);
  if (root === "accounts") return make("account", "Account", baseAction, second ?? null);
  if (root === "config") return make("provider_config", "Provider config", baseAction, second ?? null);
  if (root === "budgets") return make("budget", "Budget", baseAction, second ?? null);
  if (root === "system" && second === "routing") return make("routing", "Routing", baseAction);

  const targetType = targetTypeForPath(path);
  const resourceSeg =
    seg.find((part) => !/^v\d+$/.test(part) && !/^[a-z0-9]{16,}$/i.test(part)) ?? root ?? "resource";
  return make(targetType, titleWords(resourceSeg), baseAction, seg.length > 1 ? seg[seg.length - 1] ?? null : null);
}

const LEGACY_COARSE_LABEL = /^(GET|POST|PUT|PATCH|DELETE) (\/.*)$/;

/** The description a legacy HTTP-method target label stands for, or null for normal labels. */
export function legacyCoarseDescription(targetLabel: string | null): CoarseMutationDescription | null {
  if (!targetLabel) return null;
  const match = LEGACY_COARSE_LABEL.exec(targetLabel);
  if (!match) return null;
  return describeCoarseMutation(match[1], match[2]);
}

/**
 * Upgrade a legacy row (`POST /conversations/...`) on read: label, action,
 * target type and id all follow the same description new entries store.
 */
export function presentAuditRow<
  T extends {
    targetLabel: string | null;
    targetType?: string;
    targetId?: string | null;
    action?: string;
  },
>(row: T): T {
  const described = legacyCoarseDescription(row.targetLabel);
  if (!described) return row;
  return {
    ...row,
    targetType: described.targetType,
    targetId: row.targetId ?? described.targetId,
    targetLabel: described.targetLabel,
    action: described.action,
  } as T;
}

export type AuditRange = "all" | "24h" | "7d" | "30d" | "90d";
export const AUDIT_RANGES: readonly AuditRange[] = ["all", "24h", "7d", "30d", "90d"];
const AUDIT_RANGE_MS: Record<Exclude<AuditRange, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

export function isAuditRange(value: unknown): value is AuditRange {
  return typeof value === "string" && (AUDIT_RANGES as readonly string[]).includes(value);
}

export function auditRangeSince(range: AuditRange, now = Date.now()): Date | null {
  if (range === "all") return null;
  return new Date(now - AUDIT_RANGE_MS[range]);
}
