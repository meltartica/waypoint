import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "@/lib/api"

/**
 * The legal documents, and the sentence that links them.
 *
 * These used to be constants in `legal-dialog.tsx`. They are now instance content an
 * operator edits, so the login page reads them like any other server state: one query,
 * shared by the dialog and the footer, cached for the session because the text changes when
 * someone saves it and at no other time.
 *
 * `retry: false` is deliberate. This request is made while the login page is rendering, and
 * it already has a captcha config and an SSO config in flight; retrying a failure four times
 * would keep the legal line flickering in and out while the real problem (the API is down)
 * is the same one already showing on the form.
 */

export interface LegalSection {
  heading: string
  paragraphs: string[]
}

export interface LegalDocumentContent {
  title: string
  sections: LegalSection[]
}

export interface LegalContent {
  terms: LegalDocumentContent
  privacy: LegalDocumentContent
  footer: { text: string }
}

export function useLegalContent() {
  return useQuery({
    queryKey: ["legal", "public"],
    queryFn: () => api.get<{ data: LegalContent }>("/legal").then((r) => r.data.data),
    staleTime: Infinity,
    retry: false,
  })
}

/* ------------------------------------------------------------------ admin */

export interface LegalAdminDocument {
  title: string
  body: string
  /** `default` means no row is stored and the shipped template is being shown. */
  source: "default" | "stored"
}

export interface LegalAdminView {
  terms: LegalAdminDocument
  privacy: LegalAdminDocument
  footer: { text: string; source: "default" | "stored" }
  template: {
    terms: { title: string; body: string }
    privacy: { title: string; body: string }
    footer: { text: string }
  }
  limits: { title: number; body: number; footer: number }
}

export type LegalName = "terms" | "privacy" | "footer"

export function useLegalAdmin() {
  return useQuery({
    queryKey: ["legal", "admin"],
    queryFn: () => api.get<{ data: LegalAdminView }>("/settings/legal").then((r) => r.data.data),
  })
}

/** Both the admin view and the public content are invalidated by any write. */
function useLegalInvalidation() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: ["legal"] })
}

export function useSaveLegal() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async ({ name, fields }: { name: LegalName; fields: Record<string, string> }) => {
      const response = await api.put<{ data: LegalAdminView }>(`/settings/legal/${name}`, fields)
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}

export function useResetLegal() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async (name: LegalName) => {
      const response = await api.delete<{ data: LegalAdminView }>(`/settings/legal/${name}`)
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}
