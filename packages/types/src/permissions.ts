/**
 * The permission catalog.
 *
 * Permissions are a **fixed set defined in code**, because each one maps to a
 * real check on a route — letting an operator invent an arbitrary string would
 * create a badge that grants nothing. Roles are the customizable part: a role is
 * any combination of these keys, so "as customizable as possible" happens at the
 * role layer without ever producing a permission the server cannot enforce.
 *
 * Shared between the API (which enforces) and the dashboard (which renders the
 * badges), so the two can never disagree about what exists.
 */

export interface PermissionDef {
  key: string;
  label: string;
  /** Shown as the badge's tooltip — says what activating it actually allows. */
  description: string;
  group: PermissionGroupId;
}

export type PermissionGroupId = "accounts" | "models" | "usage" | "mcp" | "access";

export interface PermissionGroup {
  id: PermissionGroupId;
  label: string;
}

export const PERMISSION_GROUPS: PermissionGroup[] = [
  { id: "accounts", label: "Accounts & credentials" },
  { id: "models", label: "Models & pricing" },
  { id: "usage", label: "Usage & quota" },
  { id: "mcp", label: "MCP servers" },
  { id: "access", label: "Users, roles & keys" },
];

export const PERMISSIONS: PermissionDef[] = [
  {
    key: "accounts.view",
    label: "View accounts",
    description: "See the account pool, which providers exist and who configured them.",
    group: "accounts",
  },
  {
    key: "accounts.manage",
    label: "Manage accounts",
    description: "Add, edit and remove provider credentials, and sync their model lists.",
    group: "accounts",
  },
  {
    key: "models.view",
    label: "View models",
    description: "See the routable model catalog, prices and capabilities.",
    group: "models",
  },
  {
    key: "models.manage",
    label: "Manage models",
    description: "Enable or disable models gateway-wide for every user.",
    group: "models",
  },
  {
    key: "prices.sync",
    label: "Sync prices",
    description: "Refresh the models.dev pricing snapshot that every cost calculation reads.",
    group: "models",
  },
  {
    key: "usage.view",
    label: "View usage",
    description: "See request logs, token counts and costs for this instance.",
    group: "usage",
  },
  {
    key: "usage.viewAll",
    label: "View all users' usage",
    description: "Break usage down per user. Without it only your own requests are attributable.",
    group: "usage",
  },
  {
    key: "quota.view",
    label: "View provider quota",
    description: "See how much subscription allowance each provider account has left.",
    group: "usage",
  },
  {
    key: "mcp.view",
    label: "View MCP servers",
    description: "List the registered MCP servers and their public slugs.",
    group: "mcp",
  },
  {
    key: "mcp.manage",
    label: "Manage MCP servers",
    description:
      "Register, edit and delete MCP servers. This can execute local processes with the API's privileges.",
    group: "mcp",
  },
  {
    key: "mcp.invoke",
    label: "Let models call MCP tools",
    description:
      "Allow a model to trigger registered MCP tools during a chat request. Separate from managing servers: this runs local processes unattended, chosen by the model rather than by a person.",
    group: "mcp",
  },
  {
    key: "users.view",
    label: "View users",
    description: "See the user list and which role each one holds.",
    group: "access",
  },
  {
    key: "users.manage",
    label: "Manage users",
    description: "Change a user's role, or delete a user.",
    group: "access",
  },
  {
    key: "console.access",
    label: "Use the console",
    description:
      "Open the dashboard at all. Without it an account can still sign in to the chat shell, which has its own session, and nothing else.",
    group: "access",
  },
  {
    key: "roles.manage",
    label: "Manage roles",
    description: "Create, edit and delete roles, including which permissions each grants.",
    group: "access",
  },
  {
    key: "keys.view",
    label: "View gateway keys",
    description: "List the API keys clients use to reach the gateway.",
    group: "access",
  },
  {
    key: "keys.manage",
    label: "Manage gateway keys",
    description: "Create, rotate and revoke gateway keys. This grants access, so it is deliberate.",
    group: "access",
  },
  {
    key: "settings.manage",
    label: "Manage settings",
    description: "Change instance-wide gateway settings.",
    group: "access",
  },
];

/** Every permission key, for validation and for wildcard expansion. */
export const ALL_PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

/**
 * The wildcard. A role holding it passes every check, and the UI renders every
 * badge as active.
 *
 * It exists so the built-in Admin role keeps working when a new permission is
 * added: without it, every deployment's admin would silently lose access to each
 * new feature until someone edited the role by hand.
 */
export const WILDCARD = "*";

export function hasPermission(granted: readonly string[], required: string): boolean {
  return granted.includes(WILDCARD) || granted.includes(required);
}

export function hasAnyPermission(granted: readonly string[], required: readonly string[]): boolean {
  return granted.includes(WILDCARD) || required.some((r) => granted.includes(r));
}

/**
 * Permissions that imply console access even without `console.access`.
 *
 * A permission added later is not granted to a custom role unless that role holds the
 * wildcard, so requiring the new key alone would lock every existing hand-built role out of
 * the dashboard the moment it shipped. `canUseConsole` therefore treats any of the older,
 * page-level console keys as the same answer; the explicit permission exists so a role can be
 * granted access to the SHELL deliberately, and so a chat-only role has something concrete
 * to lack.
 */
const LEGACY_CONSOLE_PERMISSIONS = [
  "accounts.view",
  "models.view",
  "usage.view",
  "quota.view",
  "mcp.view",
  "users.view",
  "keys.view",
  "prices.sync",
] as const;

export const CONSOLE_ACCESS_PERMISSION = "console.access";

/**
 * May this account open the console shell?
 *
 * The console's pages each check their own permission server-side; this answers the
 * coarse question the SPA needs before it renders chrome it cannot fill, and the same
 * question the chat sidebar asks before offering "Back to Console".
 */
export function canUseConsole(granted: readonly string[]): boolean {
  if (granted.includes(WILDCARD)) return true;
  if (granted.includes(CONSOLE_ACCESS_PERMISSION)) return true;
  return hasAnyPermission(granted, LEGACY_CONSOLE_PERMISSIONS);
}

export interface RoleTemplate {
  /** Also the seeded role's name, lowercased. */
  id: string;
  label: string;
  description: string;
  permissions: string[];
}

/**
 * Starting points, not fixed tiers. Creating a role from a template copies its
 * permissions, so an operator can take "Operator" and add one capability without
 * having to reason about all sixteen from scratch.
 */
export const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    id: "chat",
    label: "Chat",
    /*
     * No permissions at all, on purpose. The chat shell needs none: it signs in to its own
     * origin and posts to the same-origin proxies. What this role LACKS is
     * `console.access`, which is what the console shell checks before it renders.
     */
    description: "The chat shell and nothing else: no dashboard, no accounts, no keys.",
    permissions: [],
  },
  {
    id: "viewer",
    label: "Viewer",
    description: "Read-only. Can look at everything, can change nothing.",
    permissions: [
      "accounts.view",
      "models.view",
      "usage.view",
      "quota.view",
      "mcp.view",
      "keys.view",
    ],
  },
  {
    id: "operator",
    label: "Operator",
    description:
      "Day-to-day management: accounts, models, pricing and MCP. Cannot touch people or keys.",
    permissions: [
      "accounts.view",
      "accounts.manage",
      "models.view",
      "models.manage",
      "prices.sync",
      "usage.view",
      "quota.view",
      "mcp.view",
      "mcp.manage",
      "mcp.invoke",
      "keys.view",
    ],
  },
  {
    id: "admin",
    label: "Admin",
    description: "Full control, including users, roles and gateway keys.",
    permissions: [WILDCARD],
  },
];

/** Roles the server relies on existing; they cannot be deleted. */
export const SYSTEM_ROLE_IDS = ROLE_TEMPLATES.map((t) => t.id);

/**
 * Labels shipped by earlier releases for built-in roles, keyed by template id.
 * The seed updates an existing row only while its label still matches one of
 * these, so an operator's own rename is never overwritten.
 */
export const LEGACY_ROLE_LABELS: Record<string, string> = {
  chat: "Chat only",
};
