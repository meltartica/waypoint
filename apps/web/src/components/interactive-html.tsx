import { useEffect, useRef, useState } from "react"
import { Check, Copy, Download, Maximize2, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { toast } from "@/lib/notify"

/**
 * A fenced `html` block from the model, run in a sandboxed frame.
 *
 * The frame is deliberately opaque-origin: no same-origin access to the dashboard, no cookies, and a
 * CSP that blocks every network request. Inline styles and scripts are what a small game or widget
 * needs; anything else is not available.
 */
const FRAME_CSS = `
:root{--background:#09090b;--foreground:#fafafa;--card:#18181b;--muted:#27272a;--muted-foreground:#a1a1aa;--border:#27272a;--primary:#fafafa;--primary-foreground:#09090b;--radius:.75rem}
@media (prefers-color-scheme:light){:root{--background:#fff;--foreground:#09090b;--card:#fff;--muted:#f4f4f5;--muted-foreground:#71717a;--border:#e4e4e7;--primary:#18181b;--primary-foreground:#fafafa}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{padding:16px;background:var(--background);color:var(--foreground);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
h1,h2,h3,p{margin:0}
.stack{display:flex;flex-direction:column;gap:12px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
.center{display:flex;align-items:center;justify-content:center;min-height:100%}
.title{font-size:18px;font-weight:650;letter-spacing:-.01em}
.subtitle{font-size:13px;color:var(--muted-foreground)}
.muted{color:var(--muted-foreground)}
.divider{height:1px;background:var(--border);margin:4px 0}
.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:16px}
.card-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.card-title{font-size:14px;font-weight:600}
.card-body{margin-top:10px}
.badge{display:inline-flex;align-items:center;border:1px solid var(--border);border-radius:999px;padding:2px 8px;font-size:11px;color:var(--muted-foreground)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 12px;border:1px solid var(--border);border-radius:calc(var(--radius) - 2px);background:var(--card);color:var(--foreground);font:inherit;font-weight:550;cursor:pointer;transition:filter .15s,transform .15s}
.btn:hover{filter:brightness(1.12)}
.btn:active{transform:translateY(1px)}
.btn-primary{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}
.btn-outline{background:transparent}
.btn-ghost{background:transparent;border-color:transparent;color:var(--muted-foreground)}
.input,select,textarea{width:100%;min-height:34px;padding:6px 10px;border:1px solid var(--border);border-radius:calc(var(--radius) - 2px);background:var(--background);color:var(--foreground);font:inherit}
.range{accent-color:var(--foreground)}
.kbd{border:1px solid var(--border);border-radius:4px;padding:1px 5px;font:11px ui-monospace,monospace;color:var(--muted-foreground)}
.progress{height:8px;overflow:hidden;border-radius:999px;background:var(--muted)}
.progress>span{display:block;height:100%;background:var(--foreground);border-radius:inherit;transition:width .2s}
.pill{display:inline-flex;border-radius:999px;background:var(--muted);padding:2px 9px;font-size:11px}
.success{color:#22c55e}.danger{color:#ef4444}
`

/** Reports the rendered content height so the parent ScrollArea owns the scrollbar. */
const REPORT_HEIGHT_SCRIPT =
  "<script>(function(){function send(){try{parent.postMessage({type:'waypoint-interactive-height',height:Math.ceil(Math.max(document.documentElement.scrollHeight,document.body.scrollHeight))},'*')}catch(e){}}window.addEventListener('load',send);window.addEventListener('resize',send);if(window.ResizeObserver)new ResizeObserver(send).observe(document.body);setTimeout(send,50);setTimeout(send,350)})()</script>"

function frameDocument(html: string): string {
  const body = html
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<\/?html[^>]*>/gi, "")
    .replace(/<\/?head[^>]*>/gi, "")
    .replace(/<\/?body[^>]*>/gi, "")
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none';"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${FRAME_CSS}</style></head><body>${body}${REPORT_HEIGHT_SCRIPT}</body></html>`
}

export function InteractiveHtml({ html, downloadName }: { html: string; downloadName?: string }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [contentHeight, setContentHeight] = useState(420)
  const inlineFrame = useRef<HTMLIFrameElement>(null)
  const expandedFrame = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!event.data || event.data.type !== "waypoint-interactive-height") return
      const source = event.source as Window | null
      if (
        source !== inlineFrame.current?.contentWindow &&
        source !== expandedFrame.current?.contentWindow
      ) {
        return
      }
      const height = Number(event.data.height)
      if (Number.isFinite(height)) setContentHeight(Math.min(8000, Math.max(120, Math.ceil(height))))
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  const download = () => {
    if (!downloadName) return
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }))
    const link = document.createElement("a")
    link.href = url
    link.download = downloadName
    link.click()
    URL.revokeObjectURL(url)
  }

  const copy = () => {
    navigator.clipboard.writeText(html).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => toast.error("Could not reach the clipboard."),
    )
  }

  return (
    <>
      <div className="not-prose my-2 overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <Sparkles className="size-3.5" /> Interactive
          </span>
          <div className="flex items-center gap-0.5">
            {downloadName ? (
              <Button size="icon-sm" variant="ghost" title="Download HTML" onClick={download}>
                <Download className="size-3.5" />
              </Button>
            ) : null}
            <Button size="icon-sm" variant="ghost" title="Copy HTML" onClick={copy}>
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </Button>
            <Button size="icon-sm" variant="ghost" title="Expand" onClick={() => setOpen(true)}>
              <Maximize2 className="size-3.5" />
            </Button>
          </div>
        </div>
        <ScrollArea
          className="pr-2.5"
          viewportClassName="rounded-none"
          viewportStyle={{ maxHeight: "min(60vh, 420px)" }}
        >
          <iframe
            ref={inlineFrame}
            title="Interactive preview"
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            loading="lazy"
            srcDoc={frameDocument(html)}
            style={{ height: `${contentHeight}px` }}
            className="block w-full border-0 bg-background"
          />
        </ScrollArea>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="inset-0 top-0 start-0 h-dvh w-full max-w-none translate-x-0 translate-y-0 rounded-none p-0 sm:max-w-none rtl:translate-x-0"
        >
          <DialogTitle className="sr-only">Interactive preview</DialogTitle>
          <div className="absolute inset-0">
            <ScrollArea className="h-full pr-2.5" viewportClassName="rounded-none">
              <iframe
                ref={expandedFrame}
                title="Interactive preview, expanded"
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                srcDoc={frameDocument(html)}
                style={{ height: `${contentHeight}px` }}
                className="block w-full border-0 bg-background"
              />
            </ScrollArea>
          </div>
          <DialogClose
            render={
              <Button
                variant="secondary"
                size="icon-sm"
                className="absolute top-3 end-3 z-10 rounded-full shadow-sm"
              />
            }
          >
            <X className="size-4" />
            <span className="sr-only">Close</span>
          </DialogClose>
        </DialogContent>
      </Dialog>
    </>
  )
}
