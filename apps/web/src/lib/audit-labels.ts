/**
 * Human labels for audit entries. The API stores stable ids (`gateway_key`,
 * `revoke_previous`) for filtering; every surface renders these names instead.
 */
const TARGET_TYPE_LABELS: Record<string, string> = {
  role: "Role",
  user: "User",
  gateway_key: "Gateway key",
  account: "Account",
  routing: "Routing",
  budget: "Budget",
  provider_config: "Provider config",
  webhook: "Webhook",
  mcp: "MCP server",
  request: "Request",
  conversation: "Conversation",
  message: "Message",
  conversation_folder: "Conversation folder",
  conversation_run: "Conversation run",
  model: "Model",
  provider: "Provider",
  plugin: "Plugin",
  personalization: "Personalization",
  memory: "Memory",
  knowledge: "Knowledge entry",
  skill: "Skill",
  quick_answer: "Quick answer",
  scheduled_task: "Scheduled task",
  file: "File",
  tenant: "Workspace",
  settings: "Settings",
};

const ACTION_LABELS: Record<string, string> = {
  create: "Created",
  update: "Updated",
  delete: "Deleted",
  enable: "Enabled",
  disable: "Disabled",
  revoke_previous: "Revoked previous key",
  extend_grace: "Extended grace",
  rotate: "Rotated",
  reset: "Reset",
  clear: "Cleared",
  set_tenant: "Changed workspace",
  send: "Sent",
  sync: "Synced",
  test: "Tested",
  toggle: "Toggled",
  probe: "Probed",
  install: "Installed",
  start: "Started",
  check: "Checked",
  run: "Started",
  cancel: "Cancelled",
  setup: "Started",
  change: "Changed",
  revoke: "Revoked",
  upload: "Uploaded",
};

function titleWords(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function targetTypeLabel(value: string): string {
  return TARGET_TYPE_LABELS[value] ?? titleWords(value);
}

export function auditTaskLabel(action: string, targetType: string): string {
  return `${actionLabel(action)} ${targetTypeLabel(targetType).toLowerCase()}`;
}

export function actionLabel(value: string): string {
  return ACTION_LABELS[value] ?? titleWords(value);
}

export function actionTone(value: string): string {
  if (value === "delete" || value === "revoke") return "bg-destructive"
  if (value === "create" || value === "upload") return "bg-emerald-500"
  if (value === "update" || value === "change" || value === "enable" || value === "disable") {
    return "bg-blue-500"
  }
  return "bg-amber-500"
}

export function sourceLabel(via: string | null): string {
  if (!via) return "System"
  if (via === "dashboard") return "Dashboard"
  if (via.startsWith("key ")) return `API key (${via.slice(4)})`
  return via
}
