import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import api from "../lib/api";

// ─── Auth ───────────────────────────────────────────────────────────
export function useLogin() {
  return useMutation({
    mutationFn: (data: { email: string; password: string }) =>
      api.post("/auth/login", data).then((r) => r.data),
  });
}

export function useSetupStatus() {
  return useQuery({
    queryKey: ["auth", "setup"],
    queryFn: () => api.get("/auth/setup").then((r) => r.data.data as { needsSetup: boolean }),
  });
}

export function useMe() {
  return useQuery({
    queryKey: ["auth", "me"],
    queryFn: () =>
      api.get("/auth/me").then(
        (r) =>
          r.data.data as {
            id: string;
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

export interface UserRow {
  id: string;
  name: string | null;
  email: string;
  createdAt: string;
  role: { id: string; name: string; label: string; isWildcard: boolean } | null;
  requestCount: number;
  gatewayKeyCount: number;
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
export function useProviders() {
  return useQuery({
    queryKey: ["providers"],
    queryFn: () => api.get("/providers").then((r) => r.data.data),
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

export function useDeleteAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/accounts/${id}`),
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
    queryFn: () =>
      api
        .get(`/tokens/analytics?range=${range}${includeUsers ? "&include=users" : ""}`)
        .then((r) => r.data.data),
  });
}

export function useRequests(range: UsageRange, page: number, pageSize = 20) {
  return useQuery({
    queryKey: ["requests", range, page, pageSize],
    placeholderData: keepPreviousData,
    queryFn: () =>
      api
        .get(`/tokens/requests?range=${range}&page=${page}&pageSize=${pageSize}`)
        .then((r) => r.data.data),
  });
}

// ─── Model catalogue (admin) ───────────────────────────────────────

export interface CatalogModelRow {
  id: string;
  provider: string;
  name: string;
  family: string | null;
  description: string | null;
  /** Capability flags from the models.dev config; false means "not advertised". */
  reasoning: boolean;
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
    mutationFn: (input: { provider: string; model: string; enabled: boolean }) =>
      api.post("/models/toggle", input).then((r) => r.data),
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: ["model-catalog"] });
      const previous = qc.getQueryData<CatalogModelRow[]>(["model-catalog"]);
      qc.setQueryData<CatalogModelRow[]>(["model-catalog"], (rows) =>
        (rows ?? []).map((row) =>
          row.id === input.model && row.provider === input.provider
            ? { ...row, enabled: input.enabled }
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
          (r.data.data ?? { accounts: [], usage: [] }) as {
            accounts: AccountQuota[];
            usage: ProviderUsage[];
          },
      ),
    staleTime: 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
  });
}

// ─── Gateway Keys ─────────────────────────────────────────────────

export interface GatewayKey {
  id: string;
  name: string;
  keyPrefix: string;
  active: boolean;
  allowedModels: "all" | string[];
  maxSessions: number;
  rateLimits: { requests: number; window: string } | null;
  schedule: { enabled: boolean; hours: [number, number]; days: number[] } | null;
  noLog: boolean;
  autoResolve: boolean;
  configManage: boolean;
  allowedConnections: "all" | string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateGatewayKeyInput {
  name: string;
  active?: boolean;
  allowedModels?: "all" | string[];
  maxSessions?: number;
  rateLimits?: { requests: number; window: string } | null;
  schedule?: { enabled: boolean; hours: [number, number]; days: number[] } | null;
  noLog?: boolean;
  autoResolve?: boolean;
  configManage?: boolean;
  allowedConnections?: "all" | string[];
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
    mutationFn: (id: string) =>
      api.post(`/v1/gateway-keys/${id}/rotate`).then((r) => r.data.data as GatewayKey & { key: string }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gateway-keys"] }),
  });
}
