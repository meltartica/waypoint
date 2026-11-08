import { useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { RotateCcw, Undo2 } from "lucide-react"
import { toast } from "@/lib/notify"
import {
  useLegalAdmin,
  useResetLegal,
  useSaveLegal,
  type LegalAdminDocument,
  type LegalName,
} from "@/hooks/useLegal"

/**
 * The legal documents, as an editor.
 *
 * The text lives on the server because the login page renders it to people who have no
 * session: the dashboard is the only place it can be changed, and a copy in the web bundle
 * would be the wrong one to be stale.
 *
 * Each card is edited and saved on its own, rather than one form for all three. A single
 * save bar would have to decide what to do when the terms are valid and the footer is not,
 * and the honest answer (save neither) makes a working document un-editable because an
 * unrelated one is momentarily wrong.
 */

type FieldErrors = Record<string, string>

/** One document, with a title and a body in the `##`-heading format. */
function DocumentCard({
  name,
  label,
  description,
  document,
  template,
  limits,
  canManage,
}: {
  name: "terms" | "privacy"
  label: string
  description: string
  document: LegalAdminDocument
  template: { title: string; body: string }
  limits: { title: number; body: number }
  canManage: boolean
}) {
  const [title, setTitle] = useState(document.title)
  const [body, setBody] = useState(document.body)
  const [errors, setErrors] = useState<FieldErrors>({})

  /*
   * Re-sync when the server value changes underneath the editor: a reset, or a save that
   * normalised the text (CRLF collapsed, trimmed). Without this the textarea would keep
   * showing what was typed even after the server stored something slightly different.
   */
  useEffect(() => {
    setTitle(document.title)
    setBody(document.body)
    setErrors({})
  }, [document.title, document.body])

  const save = useSaveLegal()
  const reset = useResetLegal()
  const dirty = title !== document.title || body !== document.body

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              {label}
              <Badge variant={document.source === "stored" ? "secondary" : "outline"} className="font-normal">
                {document.source === "stored" ? "customized" : "template"}
              </Badge>
            </CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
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
            <Button
              variant="ghost"
              size="sm"
              disabled={!canManage || document.source === "default" || reset.isPending}
              onClick={() =>
                reset.mutate(name, {
                  onSuccess: () => toast.success(`${label} reset to the template.`),
                  onError: () => toast.error(`Could not reset ${label}.`),
                })
              }
            >
              <RotateCcw />
              Reset
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <label htmlFor={`legal-${name}-title`} className="text-xs font-medium">
            Title
          </label>
          <Input
            id={`legal-${name}-title`}
            value={title}
            maxLength={limits.title}
            disabled={!canManage}
            aria-invalid={errors.title ? true : undefined}
            onChange={(event) => setTitle(event.target.value)}
          />
          {errors.title ? <p className="text-xs text-destructive">{errors.title}</p> : null}
        </div>

        <div className="space-y-2">
          <label htmlFor={`legal-${name}-body`} className="text-xs font-medium">
            Text
          </label>
          <Textarea
            id={`legal-${name}-body`}
            value={body}
            rows={14}
            disabled={!canManage}
            aria-invalid={errors.body ? true : undefined}
            onChange={(event) => setBody(event.target.value)}
            className="font-mono text-xs leading-relaxed"
          />
          <p className="text-xs text-muted-foreground">
            Start each section with <code className="font-mono">##</code>, leave a blank line
            between paragraphs, and consecutive lines are joined into one paragraph.
          </p>
          {errors.body ? <p className="text-xs text-destructive">{errors.body}</p> : null}
        </div>

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            disabled={!canManage || !dirty || save.isPending}
            onClick={() =>
              save.mutate(
                { name, fields: { title, body } },
                {
                  onSuccess: () => {
                    setErrors({})
                    toast.success(`${label} saved.`)
                  },
                  onError: (error) => {
                    const fields = (error as { response?: { data?: { error?: { fields?: FieldErrors } } } })
                      .response?.data?.error?.fields
                    setErrors(fields ?? {})
                    if (!fields) toast.error(`Could not save ${label}.`)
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

/** The sentence under the form, which is where the two documents are linked. */
function FooterCard({
  footer,
  template,
  limit,
  canManage,
}: {
  footer: { text: string; source: "default" | "stored" }
  template: string
  limit: number
  canManage: boolean
}) {
  const [text, setText] = useState(footer.text)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(footer.text)
    setError(null)
  }, [footer.text])

  const save = useSaveLegal()
  const reset = useResetLegal()
  const dirty = text !== footer.text

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              Login footer
              <Badge variant={footer.source === "stored" ? "secondary" : "outline"} className="font-normal">
                {footer.source === "stored" ? "customized" : "template"}
              </Badge>
            </CardTitle>
            <CardDescription>
              The sentence under the sign-in form. Place {"{terms}"} and {"{privacy}"} where the
              links belong; both are required, or that document cannot be opened from the login page.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={!canManage}
              onClick={() => {
                setText(template)
                setError(null)
              }}
            >
              <Undo2 />
              Insert template
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!canManage || footer.source === "default" || reset.isPending}
              onClick={() =>
                reset.mutate("footer" as LegalName, {
                  onSuccess: () => toast.success("Footer reset to the template."),
                  onError: () => toast.error("Could not reset the footer."),
                })
              }
            >
              <RotateCcw />
              Reset
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <Textarea
          value={text}
          rows={3}
          disabled={!canManage}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setText(event.target.value)}
          className="text-sm"
        />
        <p className="text-xs text-muted-foreground">
          {text.length} / {limit} characters
        </p>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            disabled={!canManage || !dirty || save.isPending}
            onClick={() =>
              save.mutate(
                { name: "footer", fields: { text } },
                {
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

export function LegalSection({ canManage }: { canManage: boolean }) {
  const { data, isLoading, isError } = useLegalAdmin()

  /*
   * The fallback bounds are the same numbers the API ships, used only while the admin view is
   * loading. `maxLength` on an input needs a number at first render, and `undefined` would
   * mean "no limit" rather than "not known yet".
   */
  const fallbackLimits = useMemo(() => ({ title: 120, body: 20_000, footer: 500 }), [])
  const limits = data?.limits ?? fallbackLimits

  if (isLoading) {
    return (
      <div className="space-y-4">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-64 w-full" />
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

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Legal</h3>
        <p className="text-xs text-muted-foreground">
          The terms and privacy policy linked from the sign-in page, and the sentence that links
          them. What is stored here is what visitors read; the template is the text this build
          ships with, and Reset returns to it.
        </p>
      </div>

      <DocumentCard
        name="terms"
        label="Terms of Service"
        description="Shown when someone opens the terms link on the sign-in page."
        document={data.terms}
        template={data.template.terms}
        limits={limits}
        canManage={canManage}
      />
      <DocumentCard
        name="privacy"
        label="Privacy Policy"
        description="Shown when someone opens the privacy link on the sign-in page."
        document={data.privacy}
        template={data.template.privacy}
        limits={limits}
        canManage={canManage}
      />
      <FooterCard
        footer={data.footer}
        template={data.template.footer.text}
        limit={limits.footer}
        canManage={canManage}
      />
    </div>
  )
}
