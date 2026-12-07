import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "../lib/api"

/*
 * Everything the gateway remembers about you, in one place.
 *
 * Six separate surfaces share this file because they share a lifecycle: they are
 * all read when their tab opens, and every write invalidates exactly the list it
 * belongs to. Splitting them across six files would add imports without adding
 * a single boundary the server does not already enforce.
 *
 * Two response conventions worth knowing before reading on:
 *
 *  - A *personalization* read returns the profile object directly as `data`,
 *    because there is exactly one of it.
 *  - Every *collection* read returns `data: { <name>: [...], encryptionAvailable }`.
 *    `encryptionAvailable` is not decoration: with no key on the server, saving
 *    is refused with a 503, and a page that cannot say why is a page that looks
 *    broken. It is surfaced next to the save controls.
 */

/* ------------------------------------------------------------------ profile */

export interface TonePreset {
  id: string
  label: string
  hint: string
}

export interface Personalization {
  customInstructions: string | null
  nickname: string | null
  occupation: string | null
  moreInfo: string | null
  tone: string
  enabled: boolean
  /** "Learn from my conversations": an extraction call after each turn. Opt-in, costs money. */
  autoCapture: boolean
  updatedAt: string | null
  encryptionAvailable: boolean
}

/**
 * The fields a save may send.
 *
 * `undefined` means "leave this alone" and `null` means "clear it": the
 * distinction is the server's, and it is why these are nullable rather than
 * optional-with-default. The form sends a field only when it was touched.
 */
export interface PersonalizationInput {
  customInstructions?: string | null
  nickname?: string | null
  occupation?: string | null
  moreInfo?: string | null
  tone?: string
  enabled?: boolean
  autoCapture?: boolean
}

export function usePersonalization() {
  return useQuery({
    queryKey: ["personalization"],
    queryFn: () => api.get("/personalization").then((r) => r.data.data as Personalization),
  })
}

/**
 * The seven presets come from the server rather than a copy in this file.
 *
 * Their ids are the stored values, so a list here would be a second definition
 * of something the database already depends on - and the two could disagree
 * without anything failing loudly.
 */
export function useTones() {
  return useQuery({
    queryKey: ["personalization-tones"],
    queryFn: () => api.get("/personalization/tones").then((r) => r.data.data as TonePreset[]),
    staleTime: Infinity,
  })
}

export function useUpdatePersonalization() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: PersonalizationInput) =>
      api.put("/personalization", input).then((r) => r.data.data as Personalization),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["personalization"] }),
  })
}

/* ------------------------------------------------------------------- memory */

export interface Memory {
  id: string
  content: string
  /** "auto" is the extraction pass; "chat" a model calling `remember`; "manual" typed by hand. */
  source: "manual" | "chat" | "auto"
  conversationId: string | null
  active: boolean
  createdAt: string
  updatedAt: string
}

interface MemoryPayload {
  memories: Memory[]
  encryptionAvailable: boolean
}

export function useMemories() {
  return useQuery({
    queryKey: ["memories"],
    queryFn: () => api.get("/memories").then((r) => r.data.data as MemoryPayload),
  })
}

export function useCreateMemory() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { content: string; source?: "manual" | "chat" }) =>
      api.post("/memories", input).then((r) => r.data.data as Memory),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memories"] }),
  })
}

export function useUpdateMemory() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string; content?: string; active?: boolean }) =>
      api.patch(`/memories/${id}`, input).then((r) => r.data.data as Memory),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memories"] }),
  })
}

export function useDeleteMemory() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/memories/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memories"] }),
  })
}

/**
 * Forget everything at once.
 *
 * A single-purpose endpoint rather than a loop over the deletes above: "delete
 * all my memories" has to be one request, or a failure halfway leaves someone
 * believing they were erased when some were not.
 */
export function useForgetAllMemories() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.delete("/memories").then((r) => r.data.data as { removed: number }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memories"] }),
  })
}

/* ------------------------------------------------------------- quick answers */

export interface QuickAnswer {
  id: string
  title: string
  triggers: string
  body: string
  direct: boolean
  command: string | null
  uses: number
  lastUsed: string | null
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface QuickAnswerInput {
  title: string
  triggers?: string
  body: string
  direct?: boolean
  command?: string | null
}

interface QuickAnswerPayload {
  quickAnswers: QuickAnswer[]
  encryptionAvailable: boolean
}

export function useQuickAnswers() {
  return useQuery({
    queryKey: ["quick-answers"],
    queryFn: () => api.get("/quick-answers").then((r) => r.data.data as QuickAnswerPayload),
  })
}

export function useCreateQuickAnswer() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: QuickAnswerInput) =>
      api.post("/quick-answers", input).then((r) => r.data.data as QuickAnswer),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["quick-answers"] }),
  })
}

export function useUpdateQuickAnswer() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: Partial<QuickAnswerInput> & { id: string; active?: boolean }) =>
      api.patch(`/quick-answers/${id}`, input).then((r) => r.data.data as QuickAnswer),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["quick-answers"] }),
  })
}

export function useDeleteQuickAnswer() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/quick-answers/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["quick-answers"] }),
  })
}

/* ---------------------------------------------------------------- knowledge */

export interface KnowledgeEntry {
  id: string
  title: string
  body: string
  keywords: string
  scope: "private" | "shared"
  active: boolean
  createdAt: string
  updatedAt: string
  mine: boolean
}

export interface KnowledgeInput {
  title: string
  body: string
  keywords?: string
  scope?: "private" | "shared"
}

interface KnowledgePayload {
  entries: KnowledgeEntry[]
  encryptionAvailable: boolean
}

/**
 * `scope: "mine"` asks for your own entries only; anything else includes entries
 * other accounts marked shared. Shared rows are the one place in this API where
 * a read is not scoped to the caller, which is why the query key carries the
 * scope: the two answers are different lists.
 */
export function useKnowledge(scope: "all" | "mine" = "all") {
  return useQuery({
    queryKey: ["knowledge", scope],
    queryFn: () =>
      api
        .get("/knowledge", { params: scope === "mine" ? { scope: "mine" } : {} })
        .then((r) => r.data.data as KnowledgePayload),
  })
}

export function useCreateKnowledge() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: KnowledgeInput) =>
      api.post("/knowledge", input).then((r) => r.data.data as KnowledgeEntry),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["knowledge"] }),
  })
}

export function useUpdateKnowledge() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      ...input
    }: Partial<KnowledgeInput> & { id: string; active?: boolean }) =>
      api.patch(`/knowledge/${id}`, input).then((r) => r.data.data as KnowledgeEntry),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["knowledge"] }),
  })
}

export function useDeleteKnowledge() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/knowledge/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["knowledge"] }),
  })
}

/* ------------------------------------------------------------------- skills */

export interface Skill {
  id: string
  name: string
  description: string
  content: string
  visibility: "private" | "public"
  active: boolean
  slug: string
  usedCount: number
  lastUsed: string | null
  createdAt: string
  updatedAt: string
  mine: boolean
}

export interface SkillInput {
  name?: string
  description?: string
  content: string
  visibility?: "private" | "public"
}

interface SkillPayload {
  skills: Skill[]
  encryptionAvailable: boolean
}

export type SkillScope = "all" | "mine" | "shared"

export function useSkills(scope: SkillScope = "all") {
  return useQuery({
    queryKey: ["skills", scope],
    queryFn: () =>
      api
        .get("/skills", { params: scope === "all" ? {} : { scope } })
        .then((r) => r.data.data as SkillPayload),
  })
}

export interface CatalogSkill {
  rank: number
  id: string
  name: string
  source: string
  slug: string
  installs: string
  url: string
  installed?: boolean
}

interface CatalogPayload {
  skills: CatalogSkill[]
  fetchedAt: string
  source: string
}

export function useSkillCatalog(query: string, enabled: boolean) {
  return useQuery({
    queryKey: ["skill-catalog", query],
    queryFn: () =>
      api
        .get("/skills/catalog", { params: { q: query || undefined, limit: 60 } })
        .then((r) => r.data.data as CatalogPayload),
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  })
}

export function useImportCatalogSkill() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { source: string; skill: string }) =>
      api.post("/skills/catalog/import", input).then((r) => r.data.data as { id: string; name: string; slug: string }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      qc.invalidateQueries({ queryKey: ["skill-catalog"] })
    },
  })
}

export function useCreateSkill() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: SkillInput) =>
      api.post("/skills", input).then((r) => r.data.data as Skill),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skills"] }),
  })
}

export function useUpdateSkill() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: Partial<SkillInput> & { id: string; active?: boolean }) =>
      api.patch(`/skills/${id}`, input).then((r) => r.data.data as Skill),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skills"] }),
  })
}

export function useDeleteSkill() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/skills/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skills"] }),
  })
}

/* --------------------------------------------------------- scheduled tasks */

export interface ScheduledTask {
  id: string
  name: string
  prompt: string
  schedule: string
  scheduleLabel: string
  provider: string | null
  model: string | null
  enabled: boolean
  lastRunAt: string | null
  nextRunAt: string | null
  lastStatus: string | null
  lastError: string | null
  lastOutput: string | null
  runCount: number
  failureCount: number
  createdAt: string
  updatedAt: string
}

export interface TaskInput {
  name: string
  prompt: string
  schedule: string
  provider?: string | null
  model?: string | null
}

interface TaskPayload {
  tasks: ScheduledTask[]
  encryptionAvailable: boolean
  defaultSchedule: string
}

export function useTasks() {
  return useQuery({
    queryKey: ["tasks"],
    queryFn: () => api.get("/scheduled-tasks").then((r) => r.data.data as TaskPayload),
  })
}

export function useCreateTask() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: TaskInput) =>
      api.post("/scheduled-tasks", input).then((r) => r.data.data as ScheduledTask),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tasks"] }),
  })
}

export function useUpdateTask() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: Partial<TaskInput> & { id: string; enabled?: boolean }) =>
      api.patch(`/scheduled-tasks/${id}`, input).then((r) => r.data.data as ScheduledTask),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tasks"] }),
  })
}

export function useDeleteTask() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete(`/scheduled-tasks/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tasks"] }),
  })
}
