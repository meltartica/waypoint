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
 * The list is an ARRAY, not a pair of named documents. That is what lets an operator add a
 * third policy, and it is why every card on the settings page is addressed by its key rather
 * than by a field name.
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
  id: string
  title: string
  sections: LegalSection[]
  /** An external page this document points at, or null. */
  link: string | null
  /** A mark shown above the title, or null. */
  logo: string | null
}

export interface LegalContent {
  documents: LegalDocumentContent[]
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
  id: string
  title: string
  body: string
  link: string
  logo: string
  /** True for the documents this build ships with, which are the ones that can be reset. */
  templated: boolean
  /** True when the stored text differs from the shipped text, or the document is the operator's own. */
  customized: boolean
}

export interface LegalAdminView {
  documents: LegalAdminDocument[]
  footer: { text: string; source: "default" | "stored" }
  template: {
    documents: { id: string; title: string; body: string }[]
    footer: { text: string }
  }
  limits: { documents: number; id: number; title: number; body: number; footer: number; url: number }
}

/** The fields a document card edits. */
export interface LegalDocumentFields {
  title: string
  body: string
  link: string
  logo: string
}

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

/**
 * Create or update one document.
 *
 * Creating one also appends its marker to the footer on the server, because a document the
 * sentence never names cannot be opened from the login page. The response is the whole view
 * rather than the document, since the footer it returns has changed too.
 */
export function useSaveLegalDocument() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async ({ id, fields }: { id: string; fields: LegalDocumentFields }) => {
      const response = await api.put<{ data: LegalAdminView }>(
        `/settings/legal/documents/${encodeURIComponent(id)}`,
        fields,
      )
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}

export function useDeleteLegalDocument() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.delete<{ data: LegalAdminView }>(
        `/settings/legal/documents/${encodeURIComponent(id)}`,
      )
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}

export function useResetLegalDocument() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post<{ data: LegalAdminView }>(
        `/settings/legal/documents/${encodeURIComponent(id)}/reset`,
      )
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}

export function useSaveLegalFooter() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async (text: string) => {
      const response = await api.put<{ data: LegalAdminView }>("/settings/legal/footer", { text })
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}

export function useReorderLegal() {
  const invalidate = useLegalInvalidation()
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const response = await api.put<{ data: LegalAdminView }>("/settings/legal/order", { ids })
      return response.data.data
    },
    onSuccess: () => invalidate(),
  })
}
