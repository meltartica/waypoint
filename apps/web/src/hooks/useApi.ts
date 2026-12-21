import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import api from "../lib/api";
import { setProviderCatalog, type ProviderCatalogRow } from "../lib/provider-catalog";

// ─── Auth ───────────────────────────────────────────────────────────
export function useLogin() {
  return useMutation({
    // `code` is the second factor: the server answers TWO_FACTOR_REQUIRED to a
    // password-only attempt on an account that has 2FA on, and the login form
    // then resubmits the same credentials with it.
    mutationFn: (data: { email: string; password: string; code?: string }) =>
      api.post("/auth/login", data).then((r) => r.data),
  });
}

export function useSetupStatus() {
  return useQuery({
    queryKey: ["auth", "setup"],
    queryFn: () => api.get("/auth/setup").then((r) => r.data.data as { needsSetup: boolean }),
  });
}

export function useMe(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["auth", "me"],
    enabled: options?.enabled ?? true,
    queryFn: () =>
      api.get("/auth/me").then(
        (r) =>
          r.data.data as {
            id: string;
            username: string | null;
            avatar: string;
            name: string | null;
            email: string;
            /** The role's `name`, e.g. "admin". Display only. */
            role: string;
            roleLabel: string;
            /** Permission keys, or ["*"]. Authorisation re-checks server-side. */
            permissions: string[];
          },
      ),
  });
}

// ─── Settings ───────────────────────────────────────────────────────
/**
 * Per-user dashboard preferences, stored as one JSON blob server-side.
 *
 * Used for things like which providers have auto-sync on. Local storage would
 * be simpler but would not follow the user to another browser, and these are
 * preferences rather than secrets.
 */
export function useSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get("/settings").then((r) => r.data.data as Record<string, unknown>),
  });
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api.patch("/settings", patch).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }),
  });
}

// ─── Spend caps ─────────────────────────────────────────────────────
/**
 * Spend caps that apply to the caller, with what has been spent against each.
 *
 * Evaluated by the same service the request path uses, so the dashboard cannot
 * disagree with the thing that actually refuses traffic.
 */
export interface BudgetStatus {
  scope: "key" | "user" | "instance";
  id?: string;
  label?: string;
  limitUsd: number;
  spentUsd: number;
  fraction: number;
  period: "day" | "month" | "total";
  action: "warn" | "block";
  periodStart: string;
  resetsAt: string | null;
  exceeded: boolean;
}

export interface BudgetPayload {
  statuses: BudgetStatus[];
  keys: BudgetStatus[];
  cacheTtlMs: number;
  periods: readonly string[];
  actions: readonly string[];
}

export function useBudgets() {
  return useQuery({
    queryKey: ["budgets"],
    queryFn: () => api.get("/budgets").then((r) => r.data.data as BudgetPayload),
    // The cap itself can overshoot by this window, so showing a fresher number
    // than the enforcement can produce would be a lie in the optimistic direction.
    refetchInterval: 30 * 1000,
  });
}

export function useUpdateInstanceBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (budget: { limitUsd: number; period: string; action: string } | null) =>
      api.put("/system/budget", budget).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["budgets"] }),
  });
}

export function useUpdateMyBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (limits: { budget?: unknown; rateLimits?: unknown }) =>
      api.put("/budgets/me", limits).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["budgets"] });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

// ─── Pricing ────────────────────────────────────────────────────────
/**
 * Refresh the models.dev pricing snapshot.
 *
 * Needs `prices.sync`. This is the remedy when a model sync reports ids with no
 * catalog entry: models.dev has added models the local snapshot predates, and a
 * model with no catalog row cannot be named, priced or routed.
 */
export function useSyncPrices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post("/prices/sync").then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["prices"] });
      qc.invalidateQueries({ queryKey: ["model-catalog"] });
      qc.invalidateQueries({ queryKey: ["models"] });
    },
  });
}

// ─── Users & roles ──────────────────────────────────────────────────
export interface RoleRow {
  id: string;
  name: string;
  label: string;
  description: string | null;
  permissions: string[];
  system: boolean;
  userCount: number;
  isWildcard: boolean;
}

export interface UserQuota {
  /** Null means no cap at all, which is different from a cap of zero (rejected). */
  budget: { limitUsd: number; period: "day" | "month" | "total"; action: "warn" | "block" } | null;
  rateLimits: { requests: number; window: string } | null;
}

export interface UserRow {
  id: string;
  tenantId: string | null;
  username: string | null;
  avatar: string;
  name: string | null;
  email: string;
  createdAt: string;
  role: { id: string; name: string; label: string; isWildcard: boolean } | null;
  requestCount: number;
  gatewayKeyCount: number;
  quota: UserQuota;
  /** This calendar month, so a quota can be read against what it is bounding. */
  monthUsage: { spentUsd: number; requests: number };
}

/**
 * Set someone else's spend cap and request limit.
 *
 * Omitted fields are left unchanged and `null` clears them, so a dialog that edits
 * one does not wipe the other.
 */
export function useUpdateUserQuota() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, quota }: { id: string; quota: { budget?: unknown; rateLimits?: unknown } }) =>
      api.patch(`/users/${id}/quota`, quota).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["budgets"] });
    },
  });
}

export function useUsers() {
  return useQuery({
    queryKey: ["users"],
    queryFn: () => api.get("/users").then((r) => r.data.data as UserRow[]),
  });
}

/** Roles plus the permission catalog and templates, in one round trip. */
export function useRoles() {
  return useQuery({
    queryKey: ["roles"],
    queryFn: () =>
      api.get("/users/roles").then(
        (r) =>
          r.data.data as {
            roles: RoleRow[];
            catalog: {
              permissions: { key: string; label: string; description: string; group: string }[];
              templates: { id: string; label: string; description: string; permissions: string[] }[];
            };
          },
      ),
  });
}

/**
 * Create an account for someone else.
 *
 * `POST /auth/register` is first-run only, so this is the only way a second person gets
 * in. The role is required: the server refuses a body without one, because an account that
 * lands on whatever the schema default is has not been decided by anybody.
 */
export function useCreateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { email: string; name?: string; password: string; roleId: string }) =>
      api.post("/users", data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

/**
 * Update a member's name, email, or replace their password.
 *
 * The server never returns the password hash; a blank password leaves the old
 * one in place, and a new password replaces it.
 */
export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...data
    }: {
      id: string;
      name?: string;
      email?: string;
      password?: string;
    }) => api.patch(`/users/${id}`, data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

export function useAssignRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { userId: string; roleId: string }) =>
      api.patch(`/users/${data.userId}/role`, { roleId: data.roleId }).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["roles"] });
    },
  });
}

export function useDeleteUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => api.delete(`/users/${userId}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["users"] }),
  });
}

export interface RoleInput {
  name?: string;
  label: string;
  description?: string | null;
  permissions: string[];
}

export function useCreateRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: RoleInput) => api.post("/users/roles", data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["roles"] });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

export function useUpdateRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { id: string } & Partial<RoleInput>) =>
      api.patch(`/users/roles/${data.id}`, data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["roles"] });
      qc.invalidateQueries({ queryKey: ["users"] });
      // Editing a role changes the caller's own permissions when they hold it.
      qc.invalidateQueries({ queryKey: ["auth", "me"] });
    },
  });
}

export function useDeleteRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/users/roles/${id}`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["roles"] });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

export function useRegister() {
  return useMutation({
    mutationFn: (data: { name?: string; email: string; password: string }) =>
      api.post("/auth/register", data).then((r) => r.data),
  });
}

// ─── Providers ──────────────────────────────────────────────────────
/**
 * The provider catalogue, which is also the dashboard's label and endpoint
 * source.
 *
 * `select` feeds it into `lib/provider-catalog.ts` as a side effect of the
 * query, so every surface that reads a provider label benefits from a page that
 * already loaded the list, without each one having to fetch it. The catalogue
 * is static for the life of a deployment, so it is cached for the session.
 */
export function useProviders(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ["providers"],
    queryFn: () => api.get("/providers").then((r) => r.data.data),
    enabled: options.enabled ?? true,
    staleTime: Infinity,
    select: (rows: unknown): ProviderCatalogRow[] => {
      setProviderCatalog(rows)
      return (Array.isArray(rows) ? rows : []) as ProviderCatalogRow[]
    },
  });
}

// ─── Accounts ───────────────────────────────────────────────────────
export function useAccounts() {
  return useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.get("/accounts").then((r) => r.data.data),
  });
}

export function useCreateAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      provider: string;
      nickname?: string;
      apiKey?: string;
      email?: string;
      priority?: number;
      endpoint?: string;
      /** Which client the requests claim to be; see `client-profiles.ts` in the adapters. */
      clientProfile?: string;
    }) => api.post("/accounts", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["accounts"] }),
  });
}

export function useBulkCreateAccounts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data:
      | { mode: "template"; provider: string; count: number; nicknamePrefix: string; apiKey?: string; priority?: number; endpoint?: string }
      | { mode: "list"; accounts: { provider: string; nickname: string; apiKey?: string; priority?: number; endpoint?: string }[] }
    ) => api.post("/accounts/bulk", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["accounts"] }),
  });
}

/**
 * Switch many at once - "enable everything I am looking at".
 *
 * The caller passes the FILTERED list, so the button acts on what the operator can see rather
 * than on the whole catalogue. That is the whole point: "enable all" on a filtered view is the
 * only form of it that is safe to press.
 */
export function useBulkToggleModels() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      items: { provider: string; model: string }[];
      enabled: boolean;
      surface?: "all" | "api" | "chat";
    }) => api.post("/models/bulk-toggle", input).then((r) => r.data),
    onSettled: () => qc.invalidateQueries({ queryKey: ["model-catalog"] }),
  });
}

export function useDeleteAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/accounts/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["accounts"] }),
  });
}

export function useRenewOAuth() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { provider: string; accountId: string }) =>
      api.post(`/oauth/${data.provider}/renew`, { accountId: data.accountId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["accounts"] }),
  });
}

// ─── Usage Analytics ────────────────────────────────────────────────
export type UsageRange = "hours" | "days" | "months" | "total";

export function useAnalytics(range: UsageRange, includeUsers: boolean) {
  return useQuery({
    queryKey: ["analytics", range, includeUsers],
    // Keep the previous range on screen while the new one loads, so adjusting
    // the range updates the numbers in place instead of blanking the page.
    placeholderData: keepPreviousData,
    // Server caches already bound usage to 10 s; avoid a refetch on every
    // navigation/remount inside the same window (background refresh still runs
    // after it goes stale).
    staleTime: 10_000,
    queryFn: () =>
      api
        .get(`/tokens/analytics?range=${range}${includeUsers ? "&include=users" : ""}`)
        .then((r) => r.data.data),
  });
}

export interface UsageTrendPoint {
  date: string;
  requests: number;
  tokens: number;
  cost: number;
}

export interface UsageTrendPayload {
  windowDays: number;
  provider: string | null;
  model: string | null;
  series: UsageTrendPoint[];
}

/** Daily gateway usage over time, optionally narrowed to one provider or model. */
export function useUsageTrend(opts: {
  provider?: string;
  model?: string;
  enabled?: boolean;
} = {}) {
  const params = new URLSearchParams();
  if (opts.provider) params.set("provider", opts.provider);
  if (opts.model) params.set("model", opts.model);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return useQuery({
    queryKey: ["usage-trend", opts.provider ?? "", opts.model ?? ""],
    enabled: opts.enabled ?? true,
    staleTime: 10_000,
    queryFn: () =>
      api.get(`/tokens/trend${suffix}`).then((r) => r.data.data as UsageTrendPayload),
  });
}

export interface OutcomePoint {
  bucket: string;
  succeeded: number;
  failed: number;
  rejected: number;
  cancelled: number;
}

export interface OutcomeStatusRow {
  key: string;
  code: number;
  label: string;
  count: number;
  share: number;
  category: "succeeded" | "failed" | "rejected" | "cancelled";
}

export interface OutcomesPayload {
  range: UsageRange;
  unit: "hour" | "day" | "month";
  since: string | null;
  total: number;
  series: OutcomePoint[];
  statuses: OutcomeStatusRow[];
}

export function useOutcomeStats(range: UsageRange) {
  return useQuery({
    queryKey: ["outcomes", range],
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    queryFn: () =>
      api.get(`/tokens/outcomes?range=${range}`).then((r) => r.data.data as OutcomesPayload),
  });
}

/**
 * URL for one page of the request log. Cursor pages omit the retired legacy `page`
 * parameter; a legacy page=1 call (Dashboard) still sends it and gets the first keyset page.
 */
export function requestsPath(
  range: UsageRange,
  page: number,
  pageSize: number,
  cursor?: string | null,
) {
  const params = new URLSearchParams({ range, pageSize: String(pageSize) });
  if (cursor) params.set("cursor", cursor);
  else params.set("page", String(page));
  return `/tokens/requests?${params.toString()}`;
}

export interface RequestPageShape {
  total?: number;
  page?: number;
  pageSize?: number;
  nextCursor?: string | null;
}

export interface RequestPageParam {
  page: number;
  cursor?: string;
}

/**
 * Next page for the request log, for both payload shapes: cursor APIs advance by
 * `nextCursor`, the legacy page API advances by page number until `total`.
 */
export function nextRequestPageParam(
  last: RequestPageShape,
  current: RequestPageParam,
  pageSize = 25,
): RequestPageParam | undefined {
  if (last.nextCursor !== undefined) {
    return last.nextCursor ? { page: current.page + 1, cursor: last.nextCursor } : undefined;
  }
  const page = last.page ?? current.page;
  const size = last.pageSize ?? pageSize;
  const total = last.total ?? 0;
  return page * size < total ? { page: page + 1 } : undefined;
}

export function useRequests(
  range: UsageRange,
  page: number,
  pageSize = 20,
  cursor?: string | null,
) {
  return useQuery({
    queryKey: ["requests", range, page, pageSize, cursor ?? null],
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    queryFn: () =>
      api
        .get(requestsPath(range, page, pageSize, cursor))
        .then((r) => r.data.data),
  });
}

// ─── Model catalogue (admin) ───────────────────────────────────────

export interface CatalogModelRow {
  /**
   * Per-surface visibility. `enabled` (below) is the pair ANDed, and is what the catalogue's
   * single switch drives; the account card drives these two separately, because a model can be
   * right for agents hitting `/v1` and wrong for the chat sidebar.
   */
  api: boolean;
  chat: boolean;
  id: string;
  provider: string;
  name: string;
  family: string | null;
  description: string | null;
  /** Capability flags from the models.dev config; false means "not advertised". */
  reasoning: boolean;
  /**
   * `reasoning_effort` values this model accepts AND the gateway forwards.
   *
   * Empty for a model that reasons without levels (a toggle), and for one whose
   * advertised levels are all dropped before they reach the provider.
   */
  thinkingLevels: string[];
  toolCall: boolean;
  attachment: boolean;
  modalities: { input?: string[]; output?: string[] } | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  pricing: {
    prompt: string;
    completion: string;
    cache_read: string;
    cache_write: string;
  } | null;
  enabled: boolean;
}

export function useModelCatalog() {
  return useQuery({
    queryKey: ["model-catalog"],
    staleTime: 10_000,
    queryFn: () => api.get("/models").then((r) => (r.data.data ?? []) as CatalogModelRow[]),
  });
}

/**
 * Switch a model on or off gateway-wide. Optimistically patches the cached row
 * so the switch responds immediately, then refetches — the disable list also
 * changes what `/v1/models` and the pickers return.
 */
export function useToggleModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      provider: string;
      model: string;
      enabled: boolean;
      /** `all` for the catalogue's single switch; a surface for the account card's pair. */
      surface?: "all" | "api" | "chat";
    }) => api.post("/models/toggle", input).then((r) => r.data),
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: ["model-catalog"] });
      const previous = qc.getQueryData<CatalogModelRow[]>(["model-catalog"]);
      qc.setQueryData<CatalogModelRow[]>(["model-catalog"], (rows) =>
        (rows ?? []).map((row) =>
          row.id === input.model && row.provider === input.provider
            ? {
                ...row,
                ...(input.surface === "api"
                  ? { api: input.enabled }
                  : input.surface === "chat"
                    ? { chat: input.enabled }
                    : { api: input.enabled, chat: input.enabled }),
                // `enabled` is the AND of the two, so it is recomputed rather than assigned.
                enabled:
                  (input.surface === "api" || input.surface === undefined
                    ? input.enabled
                    : row.api) &&
                  (input.surface === "chat" || input.surface === undefined ? input.enabled : row.chat),
              }
            : row,
        ),
      );
      return { previous };
    },
    onError: (_err, _input, context) => {
      if (context?.previous) qc.setQueryData(["model-catalog"], context.previous);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["model-catalog"] }),
  });
}

// ─── Provider Quota ────────────────────────────────────────────────

export interface QuotaWindow {
  key: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetAt: string | null;
  used?: number;
  total?: number;
  unit?: "USD" | "requests" | "percent";
}

export interface AccountQuota {
  accountId: string;
  provider: string;
  nickname: string | null;
  status: "ok" | "unavailable";
  reason?: string;
  plan?: string;
  windows: QuotaWindow[];
  raw?: unknown;
  fetchedAt: string;
}

/**
 * What Waypoint served for one provider, over all time.
 *
 * The fallback for providers with no remaining-allowance API — a per-token
 * provider, or OpenCode Zen, whose credit balance is not readable. Cost is what
 * the gateway recorded; `unpricedRequests` says how much of it is unknown rather
 * than free.
 */
export interface ProviderUsage {
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  unpricedRequests: number;
}

/**
 * Per-account quota ("what's left on this subscription"). Upstream calls take a
 * few seconds, so it is refetched on a slow interval rather than per render.
 */
export function useQuota() {
  return useQuery({
    queryKey: ["quota"],
    queryFn: () =>
      api.get("/quota").then(
        (r) =>
          (r.data.data ?? { accounts: [], usage: [], meteredProviders: [] }) as {
            accounts: AccountQuota[];
            usage: ProviderUsage[];
            /** Providers whose meter this gateway can read, from the specs. */
            meteredProviders: string[];
          },
      ),
    staleTime: 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
  });
}

// ─── Gateway Keys ─────────────────────────────────────────────────

import type { AllowedModels } from "../lib/gateway-key-models";

export type { AllowedModels };

export interface GatewayKey {
  id: string;
  name: string;
  keyPrefix: string;
  active: boolean;
  allowedModels: AllowedModels;
  maxSessions: number;
  rateLimits: { requests: number; window: string } | null;
  schedule: { enabled: boolean; hours: [number, number]; days: number[] } | null;
  noLog: boolean;
  autoResolve: boolean;
  configManage: boolean;
  allowedConnections: "all" | string[];
  /** Spend cap for calls made with this key. Absent means no cap at all. */
  budget: { limitUsd: number; period: "day" | "month" | "total"; action: "warn" | "block" } | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The outgoing credential's prefix and the end of its grace window (T3-3).
   *
   * Present only between a rotation and the window closing. A non-null
   * `previousKeyExpiresAt` in the future means the OLD key still works, which is a
   * security state the page has to show rather than leave to the operator's memory.
   */
  previousKeyPrefix?: string | null;
  previousKeyExpiresAt?: string | null;
  rotatedAt?: string | null;
}

export interface CreateGatewayKeyInput {
  name: string;
  active?: boolean;
  allowedModels?: AllowedModels;
  maxSessions?: number;
  rateLimits?: { requests: number; window: string } | null;
  schedule?: { enabled: boolean; hours: [number, number]; days: number[] } | null;
  noLog?: boolean;
  autoResolve?: boolean;
  configManage?: boolean;
  allowedConnections?: "all" | string[];
  budget?: { limitUsd: number; period: "day" | "month" | "total"; action: "warn" | "block" } | null;
  expiresAt?: string | null;
}

export function useGatewayKeys() {
  return useQuery({
    queryKey: ["gateway-keys"],
    queryFn: () => api.get("/v1/gateway-keys").then((r) => r.data.data as GatewayKey[]),
  });
}

export interface RoutableModel {
  id: string;
  name?: string;
  owned_by?: string;
  provider?: string;
}

/**
 * The models this gateway can route, for the key "restrict" picker.
 *
 * Reads the OpenAI-compatible listing (public, same set for every caller). The
 * axios baseURL is "/api", so this resolves to the API's own /v1/models after
 * the proxy strips the prefix — verified working in dev (Vite) and Docker (nginx).
 */
export function useRoutableModels() {
  return useQuery({
    queryKey: ["routable-models"],
    queryFn: () =>
      api.get("/v1/models").then((r) => (r.data.data ?? []) as RoutableModel[]),
    staleTime: 5 * 60 * 1000,
  });
}

export function useCreateGatewayKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateGatewayKeyInput) =>
      api.post("/v1/gateway-keys", data).then((r) => r.data.data as GatewayKey & { key: string }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gateway-keys"] }),
  });
}

export function useUpdateGatewayKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string } & Partial<CreateGatewayKeyInput> & { active?: boolean }) =>
      api.patch(`/v1/gateway-keys/${id}`, data).then((r) => r.data.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gateway-keys"] }),
  });
}

export function useDeleteGatewayKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/v1/gateway-keys/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gateway-keys"] }),
  });
}

export function useRotateGatewayKey() {
  const qc = useQueryClient();
  return useMutation({
    /*
     * `graceHours` is passed explicitly rather than left to the server default: the
     * caller is making a security decision (the old credential keeps working for this
     * long), and a default that silently applies is how someone ends up with a window
     * they did not intend.
     */
    mutationFn: ({ id, graceHours }: { id: string; graceHours: number }) =>
      api
        .post(`/v1/gateway-keys/${id}/rotate`, { graceHours })
        .then((r) => r.data.data as GatewayKey & { key: string; previousKeyValidUntil: string | null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["gateway-keys"] });
      qc.invalidateQueries({ queryKey: ["gateway-key-usage"] });
    },
  });
}

/** Close a rotation's grace window early (the old credential stops now), or extend it. */
export function useSetKeyGrace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revoke, hours }: { id: string; revoke?: boolean; hours?: number }) =>
      api.post(`/v1/gateway-keys/${id}/grace`, { revoke, hours }).then((r) => r.data.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gateway-keys"] }),
  });
}

// ─── Notifications ──────────────────────────────────────────────────
/**
 * The bell, read from the server so every device shows the same list.
 *
 * `staleTime` is short because the list is written by other actions in this same
 * tab: every `toast.*` call files a row and invalidates this key, so the panel that
 * opens two seconds later already has it.
 */
export function useNotifications() {
  return useQuery({
    queryKey: ["notifications"],
    queryFn: () =>
      api.get("/notifications").then(
        (r) =>
          (r.data.data ?? { items: [], unread: 0 }) as {
            items: {
              id: string;
              level: "success" | "error" | "warning" | "info";
              message: string;
              source: string | null;
              count: number;
              read: boolean;
              at: number;
              atIso: string;
            }[];
            unread: number;
          },
      ),
    staleTime: 15 * 1000,
  });
}

/** Mark every row read. Called when the panel opens: seen is seen. */
export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post("/notifications/read").then((r) => r.data.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications"] }),
  });
}

/** Empty the bell. The rows are gone for this person on every device. */
export function useClearNotifications() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete("/notifications").then((r) => r.data.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications"] }),
  });
}