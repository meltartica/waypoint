import { useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { ArrowDown, ArrowUp, Plus, RotateCcw, Trash2, Undo2, X } from "lucide-react"
import { toast } from "@/lib/notify"
import {
  useDeleteLegalDocument,
  useLegalAdmin,
  useReorderLegal,
  useResetLegalDocument,
  useSaveLegalDocument,
  useSaveLegalFooter,
  type LegalAdminDocument,
  type LegalDocumentFields,
} from "@/hooks/useLegal"

/**
 * The legal documents, as an editor.
 *
 * The text lives on the server because the login page renders it to people who have no
 * session: the dashboard is the only place it can be changed, and a copy in the web bundle
 * would be the wrong one to be stale.
 *
 * The list is the operator's, not this file's. It used to be exactly two cards, `terms` and
 * `privacy`, because the server kept exactly two rows; a third policy had nowhere to go. Now
 * the page renders whatever the server returns and offers "Add document", so the number of
 * policies is a decision rather than a constant.
 *
 * Each card is edited and saved on its own, rather than one form for all of them. A single
 * save bar would have to decide what to do when one document is valid and another is not,
 * and the honest answer (save neither) makes a working document un-editable because an
 * unrelated one is momentarily wrong.
 */

type FieldErrors = Record<string, string>

/** The body a new document starts from, so the first save is not a validation error. */
const NEW_DOCUMENT_BODY = `## Section

Write the text a visitor should read here.`

/**
 * The operator's mark, previewed under the logo field.
 *
 * Keyed on the URL by the caller, so a corrected URL replaces a failed one instead of staying
 * hidden behind the first failure. A URL that does not load shows a line of text rather than
 * the browser's broken-image glyph, because the point of the preview is to tell the operator
 * whether the URL works.
 */
function LogoPreview({ src }: { src: string }) {
  const [failed, setFailed] = useState(false)
  if (!src.trim()) return null
  if (failed) {
    return <p className="text-xs text-destructive">That image did not load. Check the URL is public.</p>
  }
  return (
    <img
      src={src}
      alt=""
      className="h-8 max-w-full object-contain sm:max-w-[12rem]"
      onError={() => setFailed(true)}
    />
  )
}

/** One document, with a title, optional link and logo, and a body in the `##`-heading format. */
function DocumentCard({
  document,
  template,
  existingIds,
  canManage,
  limit,
  index,
  total,
  onMove,
  onCancelDraft,
}: {
  /** Null while a new document is being written and has not been saved yet. */
  document: LegalAdminDocument | null
  template: { id: string; title: string; body: string } | null
  /** The keys already in use, so a new document cannot silently overwrite one of them. */
  existingIds: string[]
  canManage: boolean
  limit: number
  index: number
  total: number
  onMove: (direction: -1 | 1) => void
  onCancelDraft: () => void
}) {
  const isDraft = document === null
  const [id, setId] = useState(document?.id ?? "")
  const [title, setTitle] = useState(document?.title ?? "")
  const [body, setBody] = useState(document?.body ?? NEW_DOCUMENT_BODY)
  const [link, setLink] = useState(document?.link ?? "")
  const [logo, setLogo] = useState(document?.logo ?? "")
  const [errors, setErrors] = useState<FieldErrors>({})

  /*
   * Re-sync when the server value changes underneath the editor: a reset, or a save that
   * normalised the text (CRLF collapsed, trimmed). Without this the textarea would keep
   * showing what was typed even after the server stored something slightly different.
   */
  useEffect(() => {
    if (!document) return
    setId(document.id)
    setTitle(document.title)
    setBody(document.body)
    setLink(document.link)
    setLogo(document.logo)
    setErrors({})
  }, [document?.id, document?.title, document?.body, document?.link, document?.logo])

  const save = useSaveLegalDocument()
  const reset = useResetLegalDocument()
  const remove = useDeleteLegalDocument()

  const fields: LegalDocumentFields = { title, body, link, logo }
  const documentId = document?.id ?? id
  const dirty =
    isDraft ||
    title !== document?.title ||
    body !== document?.body ||
    link !== document?.link ||
    logo !== document?.logo

  const label = isDraft ? "New document" : document?.title || document?.id || "Document"

  /*
   * A key that already exists would be an upsert, not an addition: the "new" card would
   * silently rewrite a document the operator can see on the same page. The server cannot tell
   * the difference, so the check belongs here.
   */
  const duplicate = isDraft && existingIds.includes(id.trim().toLowerCase())

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 break-words">{label}</span>
              {isDraft ? (
                <Badge variant="outline" className="font-normal">
                  not saved
                </Badge>
              ) : (
                <>
                  <Badge variant={document?.customized ? "secondary" : "outline"} className="font-normal">
                    {document?.templated ? (document.customized ? "customized" : "template") : "custom"}
                  </Badge>
                  <span className="rounded bg-muted px-1 py-0.5 text-xs font-normal text-muted-foreground">
                    {`{${document?.id}}`}
                  </span>
                </>
              )}
            </CardTitle>
          </div>
          <div className="flex w-full flex-wrap items-center gap-1 sm:w-auto sm:justify-end">
            {!isDraft ? (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-9 sm:size-8"
                  aria-label="Move up"
                  disabled={!canManage || index === 0}
                  onClick={() => onMove(-1)}
                >
                  <ArrowUp />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-9 sm:size-8"
                  aria-label="Move down"
                  disabled={!canManage || index === total - 1}
                  onClick={() => onMove(1)}
                >
                  <ArrowDown />
                </Button>
              </>
            ) : null}
            {template ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-9 px-3 sm:h-8"
                disabled={!canManage}
                onClick={() => {
                  setTitle(template.title)
                  setBody(template.body)
                  setErrors({})
                }}
              >
                <Undo2 />
                Insert template
              </Button>
            ) : null}
            {!isDraft && template ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-9 px-3 sm:h-8"
                disabled={!canManage || reset.isPending}
                onClick={() => {
                  if (!document) return
                  reset.mutate(document.id, {
                    onSuccess: () => toast.success(`${document.title} reset to the template.`),
                    onError: () => toast.error(`Could not reset ${document.title}.`),
                  })
                }}
              >
                <RotateCcw />
                Reset
              </Button>
            ) : null}
            {isDraft ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-9 px-3 sm:h-8"
                disabled={save.isPending}
                onClick={onCancelDraft}
              >
                <X />
                Cancel
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="h-9 px-3 sm:h-8"
                disabled={!canManage || remove.isPending}
                onClick={() => {
                  if (!document) return
                  if (!confirm(`Delete "${document.title}"? Its marker is removed from the footer too.`)) return
                  remove.mutate(document.id, {
                    onSuccess: () => toast.success(`${document.title} deleted.`),
                    onError: () => toast.error(`Could not delete ${document.title}.`),
                  })
                }}
              >
                <Trash2 />
                Delete
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {isDraft ? (
          <div className="space-y-2">
            <label htmlFor="legal-new-id" className="text-sm font-medium">
              Key
            </label>
            <Input
              id="legal-new-id"
              value={id}
              maxLength={limit}
              placeholder="cookies"
              disabled={!canManage}
              aria-invalid={errors.id || duplicate ? true : undefined}
              onChange={(event) => setId(event.target.value)}
            />
            {duplicate ? (
              <p className="text-xs text-destructive">
                There is already a document with that key. Pick another one.
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Lowercase letters, digits and hyphens. Footer marker:{" "}
              <span className="rounded bg-muted px-1 py-0.5">{`{${id || "key"}}`}</span>
            </p>
            {errors.id ? <p className="text-xs text-destructive">{errors.id}</p> : null}
          </div>
        ) : null}

        <div className="space-y-2">
          <label htmlFor={`legal-${document?.id ?? "new"}-title`} className="text-sm font-medium">
            Title
          </label>
          <Input
            id={`legal-${document?.id ?? "new"}-title`}
            value={title}
            maxLength={120}
            placeholder="Cookie Policy"
            disabled={!canManage}
            aria-invalid={errors.title ? true : undefined}
            onChange={(event) => setTitle(event.target.value)}
          />
          {errors.title ? <p className="text-xs text-destructive">{errors.title}</p> : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor={`legal-${document?.id ?? "new"}-link`} className="text-sm font-medium">
              Link (optional)
            </label>
            <Input
              id={`legal-${document?.id ?? "new"}-link`}
              value={link}
              maxLength={500}
              placeholder="https://example.com/terms"
              disabled={!canManage}
              aria-invalid={errors.link ? true : undefined}
              onChange={(event) => setLink(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              External URL. Without body text, the footer opens it directly.
            </p>
            {errors.link ? <p className="text-xs text-destructive">{errors.link}</p> : null}
          </div>

          <div className="space-y-2">
            <label htmlFor={`legal-${document?.id ?? "new"}-logo`} className="text-sm font-medium">
              Logo (optional)
            </label>
            <Input
              id={`legal-${document?.id ?? "new"}-logo`}
              value={logo}
              maxLength={500}
              placeholder="https://cdn.example.com/logo.svg"
              disabled={!canManage}
              aria-invalid={errors.logo ? true : undefined}
              onChange={(event) => setLogo(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">Image URL shown above the title.</p>
            {errors.logo ? <p className="text-xs text-destructive">{errors.logo}</p> : null}
            <LogoPreview key={logo} src={logo} />
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor={`legal-${document?.id ?? "new"}-body`} className="text-sm font-medium">
            Text
          </label>
          <Textarea
            id={`legal-${document?.id ?? "new"}-body`}
            value={body}
            rows={14}
            disabled={!canManage}
            aria-invalid={errors.body ? true : undefined}
            onChange={(event) => setBody(event.target.value)}
            className="min-h-56 text-sm leading-relaxed"
          />
          <p className="text-xs text-muted-foreground">
            Start sections with <span className="rounded bg-muted px-1 py-0.5">##</span>, with a
            blank line between paragraphs. Leave empty for a link-only document.
          </p>
          {errors.body ? <p className="text-xs text-destructive">{errors.body}</p> : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            className="h-9 w-full px-3 sm:h-8 sm:w-auto"
            disabled={!canManage || !dirty || duplicate || save.isPending}
            onClick={() =>
              save.mutate(
                { id: documentId, fields },
                {
                  onSuccess: () => {
                    setErrors({})
                    toast.success(`${title || "Document"} saved.`)
                    if (isDraft) onCancelDraft()
                  },
                  onError: (error) => {
                    const fields = (error as { response?: { data?: { error?: { fields?: FieldErrors } } } })
                      .response?.data?.error?.fields
                    setErrors(fields ?? {})
                    if (!fields) toast.error("Could not save the document.")
                  },
                },
              )
            }
          >
            Save
          </Button>
          {dirty ? <span className="text-xs text-muted-foreground">Unsaved changes</span> : null}
        </div>
      </CardContent>
    </Card>
  )
}

/** The sentence under the form, which is where the documents are linked. */
function FooterCard({
  footer,
  template,
  limit,
  documents,
  canManage,
}: {
  footer: { text: string; source: "default" | "stored" }
  template: string
  limit: number
  documents: LegalAdminDocument[]
  canManage: boolean
}) {
  const [text, setText] = useState(footer.text)
  const [error, setError] = useState<string | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setText(footer.text)
    setError(null)
  }, [footer.text])

  const save = useSaveLegalFooter()
  const dirty = text !== footer.text

  /*
   * The markers are inserted at the caret rather than appended, because the whole point of
   * the sentence being editable is that the operator decides where each link sits. A button
   * that only appended would make the first edit a cut-and-paste.
   */
  const insert = (id: string) => {
    const token = `{${id}}`
    const element = textarea.current
    if (!element) {
      setText((current) => `${current.trimEnd()} ${token}`)
      return
    }
    const start = element.selectionStart ?? text.length
    const end = element.selectionEnd ?? start
    const next = `${text.slice(0, start)}${token}${text.slice(end)}`
    setText(next)
    requestAnimationFrame(() => {
      element.focus()
      element.setSelectionRange(start + token.length, start + token.length)
    })
  }

  /* Which documents the sentence does not mention yet. The server rejects a save that misses one. */
  const missing = documents.filter((document) => !text.includes(`{${document.id}}`))

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
              <span>Login footer</span>
              <Badge variant={footer.source === "stored" ? "secondary" : "outline"} className="font-normal">
                {footer.source === "stored" ? "customized" : "template"}
              </Badge>
            </CardTitle>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 w-full px-3 sm:h-8 sm:w-auto"
            disabled={!canManage}
            onClick={() => {
              setText(template)
              setError(null)
            }}
          >
            <Undo2 />
            Insert template
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea
          ref={textarea}
          value={text}
          rows={3}
          disabled={!canManage}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setText(event.target.value)}
          className="text-sm"
        />

        <div className="flex flex-wrap items-center gap-1.5">
          {documents.map((document) => (
            <Button
              key={document.id}
              variant="outline"
              size="sm"
              className="h-9 px-2.5 sm:h-8"
              disabled={!canManage}
              onClick={() => insert(document.id)}
            >
              <span>{`{${document.id}}`}</span>
            </Button>
          ))}
        </div>

        <p className="text-xs text-muted-foreground">
          {text.length} / {limit} characters
        </p>

        {missing.length > 0 ? (
          <p className="text-xs text-amber-600 dark:text-amber-500">
            Missing footer markers: {missing.map((document) => `{${document.id}}`).join(", ")}.
          </p>
        ) : null}

        {error ? <p className="text-xs text-destructive">{error}</p> : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            className="h-9 w-full px-3 sm:h-8 sm:w-auto"
            disabled={!canManage || !dirty || save.isPending}
            onClick={() =>
              save.mutate(text, {
                onSuccess: () => {
                  setError(null)
                  toast.success("Footer saved.")
                },
                onError: (err) => {
                  const message = (err as { response?: { data?: { error?: { fields?: { text?: string } } } } })
                    .response?.data?.error?.fields?.text
                  setError(message ?? null)
                  if (!message) toast.error("Could not save the footer.")
                },
              })
            }
          >
            Save
          </Button>
          {dirty ? <span className="text-xs text-muted-foreground">Unsaved changes</span> : null}
        </div>
      </CardContent>
    </Card>
  )
}

export function LegalSection({ canManage }: { canManage: boolean }) {
  const { data, isLoading, isError } = useLegalAdmin()
  const reorder = useReorderLegal()
  const [adding, setAdding] = useState(false)

  /*
   * The fallback bounds are the same numbers the API ships, used only while the admin view is
   * loading. `maxLength` on an input needs a number at first render, and `undefined` would
   * mean "no limit" rather than "not known yet".
   */
  const fallbackLimits = useMemo(
    () => ({ documents: 20, id: 32, title: 120, body: 20_000, footer: 500, url: 500 }),
    [],
  )
  const limits = data?.limits ?? fallbackLimits

  if (isLoading) {
    return (
      <div className="space-y-4">
        {[0, 1, 2].map((index) => (
          <div key={index} className="space-y-3 rounded-xl border bg-card p-4">
            <div className="flex items-center gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-5 w-16 rounded-full" />
            </div>
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        ))}
      </div>
    )
  }

  if (isError || !data) {
    return (
      <p className="text-sm text-muted-foreground">
        The legal documents could not be loaded. Check that the gateway is reachable, then reload this page.
      </p>
    )
  }

  const documents = data.documents
  const atLimit = documents.length >= limits.documents

  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= documents.length) return
    const ids = documents.map((document) => document.id)
    const moved = ids[index]!
    ids[index] = ids[target]!
    ids[target] = moved
    reorder.mutate(ids, {
      onError: () => toast.error("Could not change the order."),
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          className="h-9 w-full px-3 sm:h-8 sm:w-auto"
          disabled={!canManage || atLimit || adding}
          onClick={() => setAdding(true)}
        >
          <Plus />
          Add document
        </Button>
        <span className="text-xs text-muted-foreground">
          {documents.length} of {limits.documents} documents
        </span>
      </div>

      {documents.map((document, index) => (
        <DocumentCard
          key={document.id}
          document={document}
          template={data.template.documents.find((entry) => entry.id === document.id) ?? null}
          existingIds={[]}
          canManage={canManage}
          limit={limits.id}
          index={index}
          total={documents.length}
          onMove={(direction) => move(index, direction)}
          onCancelDraft={() => undefined}
        />
      ))}

      {adding ? (
        <DocumentCard
          document={null}
          template={null}
          existingIds={documents.map((entry) => entry.id)}
          canManage={canManage}
          limit={limits.id}
          index={documents.length}
          total={documents.length + 1}
          onMove={() => undefined}
          onCancelDraft={() => setAdding(false)}
        />
      ) : null}

      <FooterCard
        footer={data.footer}
        template={data.template.footer.text}
        limit={limits.footer}
        documents={documents}
        canManage={canManage}
      />
    </div>
  )
}
