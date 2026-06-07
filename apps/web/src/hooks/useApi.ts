import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import api from "../lib/api";

// ─── Auth ───────────────────────────────────────────────────────────
export function useLogin() {
  return useMutation({
    mutationFn: (data: { email: string; password: string }) =>
      api.post("/auth/login", data).then((r) => r.data),
  });
}

export function useRegister() {
  return useMutation({
    mutationFn: (data: { email: string; password: string }) =>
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
      apiKey?: string;
      email?: string;
    }) => api.post("/accounts", data).then((r) => r.data),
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

// ─── Token Usage ────────────────────────────────────────────────────
export function useTokenUsage(days = 30) {
  return useQuery({
    queryKey: ["tokens", "usage", days],
    queryFn: () =>
      api.get(`/tokens/usage?days=${days}`).then((r) => r.data.data),
  });
}

export function useRecentRequests(limit = 50) {
  return useQuery({
    queryKey: ["tokens", "requests", limit],
    queryFn: () =>
      api.get(`/tokens/requests?limit=${limit}`).then((r) => r.data.data),
  });
}
