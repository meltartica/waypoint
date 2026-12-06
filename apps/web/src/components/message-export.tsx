"use client"

import * as React from "react"
import { Check, Download, FileText, FileType, Loader2 } from "lucide-react"

import { downloadDocument } from "@/lib/export-file"
import { toast } from "@/lib/notify"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

/**
 * Turn an answer into a file you can send someone.
 *
 * The renderer is the API's, not the browser's: a `.docx` is a zip of XML and a Word document has to
 * open in Word, which is the one thing a client-side "save as .doc" trick cannot promise. So the
 * Markdown goes up and the bytes come back - nothing is stored on either side, which is also why this
 * works for an incognito turn.
 *
 * Four formats, and PDF is not one of them: a text PDF needs font metrics and page breaking, and the
 * honest options were a large dependency or a document that looks wrong. `.docx` covers Word, Pages,
 * LibreOffice and Google Docs, and the HTML file prints to PDF from any browser.
 */
const FORMATS = [
  { format: "docx", label: "Word document (.docx)", Icon: FileText },
  { format: "html", label: "Web page (.html)", Icon: FileType },
  { format: "md", label: "Markdown (.md)", Icon: FileType },
  { format: "txt", label: "Plain text (.txt)", Icon: FileType },
] as const

export function MessageExport({ markdown }: { markdown: string }) {
  const [busy, setBusy] = React.useState<string | null>(null)
  const [done, setDone] = React.useState<string | null>(null)
  const [open, setOpen] = React.useState(false)

  const download = async (format: string) => {
    setBusy(format)
    try {
      // No title: the server takes it from the answer's first heading, and falls back itself.
      await downloadDocument({ title: "", markdown, format })
      setDone(format)
      setTimeout(() => setDone(null), 1500)
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? err?.message ?? "The file could not be made.")
    } finally {
      setBusy(null)
      setOpen(false)
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Download"
            title="Download this answer as a file"
            disabled={markdown.trim().length === 0}
          />
        }
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : done ? <Check className="size-3.5" /> : <Download className="size-3.5" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-xs text-muted-foreground">Download as</DropdownMenuLabel>
          {FORMATS.map(({ format, label, Icon }) => (
            <DropdownMenuItem
              key={format}
              // `onClick`, not `onSelect`: Base UI's MenuItem has no `onSelect` (see the guard test).
              onClick={() => void download(format)}
              disabled={busy !== null}
              className="gap-2 text-xs"
            >
              <Icon className="size-3.5" />
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
