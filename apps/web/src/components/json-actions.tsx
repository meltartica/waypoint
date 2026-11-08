import * as React from "react"
import { Check, Copy, Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/notify"

/**
 * Copy / download a JSON snapshot of `data`.
 *
 * Used by the request detail panel so a row can be handed to someone else (or
 * attached to a bug report) without screenshots. The filename is derived from
 * `filename` when given, since a bare "request.json" tells you nothing later.
 */
export function JsonActions({
  data,
  filename,
  className,
}: {
  data: unknown
  filename: string
  className?: string
}) {
  const [copied, setCopied] = React.useState(false)

  const serialized = React.useMemo(() => JSON.stringify(data, null, 2), [data])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(serialized)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
      toast.success("Request JSON copied")
    } catch {
      // Clipboard is unavailable over plain HTTP on some hosts, so say so rather
      // than appearing to succeed.
      toast.error("Could not access the clipboard. Try Download instead")
    }
  }

  const download = () => {
    const blob = new Blob([serialized], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = filename.endsWith(".json") ? filename : `${filename}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    // Revoke on the next tick so the download has started.
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  return (
    <div className={className}>
      <Button variant="outline" size="sm" onClick={copy}>
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        {copied ? "Copied" : "Copy JSON"}
      </Button>
      <Button variant="outline" size="sm" onClick={download}>
        <Download className="size-3.5" />
        Download JSON
      </Button>
    </div>
  )
}

