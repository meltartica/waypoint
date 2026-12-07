import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "@/lib/api"

export interface PluginSkill {
  name: string
  description?: string
  content: string
}

export interface PluginManifest {
  name: string
  description?: string
  version?: string
  author?: string
  homepage?: string
  theme?: Record<string, string>
  ui?: PluginUi
  skills: PluginSkill[]
}

export interface PluginPage {
  slug: string
  title: string
  description: string
  body: string
}

export interface PluginSetting {
  key: string
  label: string
  description: string
  type: "toggle" | "text" | "select"
  default?: boolean | string
  options?: { label: string; value: string }[]
}

export interface PluginUi {
  sidebar: { label: string; icon: string; page: string }[]
  pages: PluginPage[]
  settings: PluginSetting[]
}

export interface PluginUiEntry {
  id: string
  name: string
  sidebar: PluginUi["sidebar"]
  settings: PluginSetting[]
}

export interface PluginSummary {
  id: string
  name: string
  slug: string
  description: string
  version: string
  visibility: "private" | "public"
  mine: boolean
  builtin?: boolean
  installed?: boolean
  hasTheme?: boolean
  skillCount: number
  installCount: number
  createdAt: string
  updatedAt: string
}

export interface PluginDetail extends PluginSummary {
  manifest: PluginManifest
}

interface PluginPayload {
  plugins: PluginSummary[]
  encryptionAvailable: boolean
}

export type PluginScope = "all" | "mine" | "shared"

export function usePlugins(scope: PluginScope = "all") {
  return useQuery({
    queryKey: ["plugins", scope],
    queryFn: () =>
      api
        .get("/plugins", { params: scope === "all" ? {} : { scope } })
        .then((r) => r.data.data as PluginPayload),
  })
}

export function usePlugin(id: string | null) {
  return useQuery({
    queryKey: ["plugins", "detail", id],
    queryFn: () => api.get(`/plugins/${id}`).then((r) => r.data.data as PluginDetail),
    enabled: !!id,
    staleTime: 30_000,
  })
}

/** The installed plugins that add a sidebar entry, page or setting. */
export function usePluginUi() {
  return useQuery({
    queryKey: ["plugin-ui"],
    queryFn: () => api.get("/plugins/ui").then((r) => r.data.data.plugins as PluginUiEntry[]),
    staleTime: 60_000,
  })
}

export function useCreatePlugin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { manifest: PluginManifest; visibility?: "private" | "public" }) =>
      api.post("/plugins", input).then((r) => r.data.data as PluginSummary),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["plugins"] })
      qc.invalidateQueries({ queryKey: ["plugin-ui"] })
    },
  })
}

export function useUpdatePlugin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      ...input
    }: { id: string; manifest?: PluginManifest; visibility?: "private" | "public" }) =>
      api.patch(`/plugins/${id}`, input).then((r) => r.data.data as PluginSummary),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["plugins"] })
      qc.invalidateQueries({ queryKey: ["plugin-ui"] })
    },
  })
}

export function useDeletePlugin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/plugins/${id}`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["plugins"] })
      qc.invalidateQueries({ queryKey: ["plugin-ui"] })
    },
  })
}

export function useInstallPlugin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      api.post(`/plugins/${id}/install`).then((r) => r.data.data as { installed: number; plugin: PluginSummary }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["plugins"] })
      qc.invalidateQueries({ queryKey: ["plugin-ui"] })
      qc.invalidateQueries({ queryKey: ["skills"] })
    },
  })
}
