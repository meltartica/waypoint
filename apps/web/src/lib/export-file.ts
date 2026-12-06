/**
 * Ask the gateway to render an answer as a file, and hand it to the browser.
 *
 * One function for both callers - the footer's Download menu and the document card a turn produces -
 * because the interesting parts (the bearer-authenticated POST, a blob URL, and the filename the
 * SERVER chose) are exactly the parts that must not be written twice.
 */
import api from "@/lib/api"

export interface DocumentSpec {
  title: string
  markdown: string
  /** `docx` | `html` | `md` | `txt`. Anything else is refused by the route. */
  format: string
}

/** The filename the server chose, so a title with an accent survives; else a fallback. */
function filenameFrom(disposition: string | undefined, fallback: string): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition ?? "")?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded)
    } catch {
      /* Fall through to the plain filename. */
    }
  }
  return /filename="([^"]+)"/i.exec(disposition ?? "")?.[1] ?? fallback
}

/** Download one document. Throws with the server's message when the render fails. */
export async function downloadDocument(spec: DocumentSpec): Promise<void> {
  const response = await api.post(
    "/export",
    { markdown: spec.markdown, title: spec.title, format: spec.format },
    { responseType: "blob" },
  )
  const name = filenameFrom(response.headers["content-disposition"] as string | undefined, `${spec.title}.${spec.format}`)
  const url = URL.createObjectURL(response.data as Blob)
  const link = document.createElement("a")
  link.href = url
  link.download = name
  link.click()
  // Revoked on a later task: revoking synchronously can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
