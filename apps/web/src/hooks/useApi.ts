import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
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
      api
        .get("/auth/me")
        .then((r) => r.data.data as { id: string; name: string | null; email: string; role: string }),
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
    queryFn: () =>
      api
        .get(`/tokens/analytics?range=${range}${includeUsers ? "&include=users" : ""}`)
        .then((r) => r.data.data),
  });
}

export function useRequests(range: UsageRange, page: number, pageSize = 20) {
  return useQuery({
    queryKey: ["requests", range, page, pageSize],
    queryFn: () =>
      api
        .get(`/tokens/requests?range=${range}&page=${page}&pageSize=${pageSize}`)
        .then((r) => r.data.data),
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
