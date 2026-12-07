import { useState, useEffect, useLayoutEffect, useMemo, useRef, memo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { notifyAnswerReady, userIsLookingElsewhere } from "@/lib/desktop-alerts"
import { readCachedConversation } from "@/lib/conversation-cache"
import { PageHeaderActions } from "@/components/page-header-actions"
import { streamIncognito } from "@/lib/incognito"
import { mergeAttribution } from "@/lib/transcript-merge"
import {
  rememberIncognitoReturn,
  takeIncognitoReturn,
  toggleIncognito,
  useIncognitoMode,
} from "@/lib/incognito-mode"
import { useMe } from "@/hooks/useApi"
import {
  buildCitationIndex,
  primaryCitation,
  stripTrailingSourceList,
  type CitationIndex,
  type CitationSource,
} from "@/lib/citations"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ConversationSettings } from "@/components/conversation-settings"
import {
  CardActions,
  PreviewThumbnail,
  SiteFavicon,
  usePagePreview,
} from "@/components/link-preview"
import { InteractiveHtml } from "@/components/interactive-html"
import { MessageExport } from "@/components/message-export"
import { downloadDocument } from "@/lib/export-file"
import { Skeleton } from "@/components/ui/skeleton"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Badge } from "@/components/ui/badge"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Brain, ChevronDown, ChevronRight, Sparkles } from "lucide-react"
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from "@/components/ui/message-scroller"
import { useMessageScroller, useMessageScrollerVisibility } from "@shadcn/react/message-scroller"
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import { Switch } from "@/components/ui/switch"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useIsMobile } from "@/hooks/use-mobile"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from "@/components/ui/combobox"
import {
  ArrowUp,
  Bookmark,
  Server,
  Boxes,
  Image,
  AudioLines,
  Video,
  Type,
  FileText,
  Camera,
  Zap,
  Wrench,
  Globe,
  VenetianMask,
  TriangleAlert,
  Download,
  Loader2,
  SquareTerminal,
  Paperclip,
  Plus,
  X,
  Slash,
  BookMarked,
  MessageSquarePlus,
  Settings2,
  History as HistoryIcon,
  Copy,
  Check,
  ThumbsUp,
  ThumbsDown,
  RotateCcw,
  Share2,
} from "lucide-react"
import { Spinner } from "@/components/ui/spinner"
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment"
import { UserAvatar } from "@/components/user-avatar"
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { providerLabels, providerLogos, toUrlName } from "./Providers"
import { Markdown } from "@/components/markdown"
import { useLocalStorage, usePersistedFlag } from "@/hooks/use-local-storage"
import {
  useAppendMessages,
  useConversation,
  useCreateConversation,
  useCreatePrompt,
  useSavedPrompts,
  useUpdateConversation,
  type OutgoingMessage,
} from "@/hooks/useConversations"
import { useConversationSelection, setActiveConversation } from "@/lib/conversation-selection"
import { useSidebar } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

/**
 * One item in an assistant turn, in the order it happened.
 *
 * An assistant reply is NOT one block of text. The model thinks, may answer,
 * calls a tool, thinks again, then answers again — and each of those is a
 * distinct thing the reader wants to see separately. Modelling the turn as a
 * single bubble with reasoning and tool runs bolted inside it made a tool call
 * look like part of the answer and gave every tool call one shared collapse.
 *
 * Segments keep the order, and each renders — and collapses — on its own.
 */
type Segment =
  | {
      kind: "thought"
      /** Stable across renders; also the React key. */
      key: string
      text: string
      /** Frozen when the thought closes, so the header stops counting. */
      durationMs?: number
      /** Still receiving tokens — drives the shimmer. */
      live?: boolean
    }
  | {
      kind: "tool"
      key: string
      name: string
      /** Raw JSON as the model emitted it. */
      args: string
      /** Provider call id — matches a result frame to the request that opened it. */
      callId?: string
      /** Call index, used before an id has streamed in. */
      callIndex?: number
      /** Undefined until the gateway reports a result. */
      ok?: boolean
      content?: string
      /** A file this call produced (`create_document`): rendered as a download card. */
      document?: { title: string; format: string; markdown: string }
    }
  | { kind: "text"; key: string; text: string }

/**
 * The server's persisted segments, as the transcript renders them.
 *
 * Two differences, both structural rather than cosmetic: the renderer keys every row
 * (React needs a stable key, and a thought's duration is stored against its key), and the
 * server's tool rows carry `arguments` where the client uses `args`. Nothing here invents
 * a `live` flag: a persisted row is finished by definition, which is what stops the
 * spinner coming back after a reload.
 */
function normaliseRunSegments(raw: unknown): Segment[] {
  if (!Array.isArray(raw)) return []
  const out: Segment[] = []
  raw.forEach((value, index) => {
    const segment = value as Record<string, unknown>
    const kind = segment?.kind
    if (kind === "text") {
      out.push({ kind: "text", key: `run-text-${index}`, text: String(segment.text ?? "") })
      return
    }
    if (kind === "thought") {
      out.push({ kind: "thought", key: `run-thought-${index}`, text: String(segment.text ?? "") })
      return
    }
    if (kind === "tool") {
      out.push({
        kind: "tool",
        key: `run-tool-${index}`,
        name: String(segment.name ?? "tool"),
        args: String(segment.arguments ?? ""),
        ...(typeof segment.id === "string" && segment.id ? { callId: segment.id } : {}),
        ...(typeof segment.ok === "boolean" ? { ok: segment.ok } : {}),
        ...(typeof segment.content === "string" ? { content: segment.content } : {}),
        ...(segment.document && typeof segment.document === "object"
          ? { document: segment.document as { title: string; format: string; markdown: string } }
          : {}),
      })
    }
  })
  return out
}

/**
 * A stored conversation, as the transcript renders it.
 *
 * One function for both sources - the network and this device's cache - so a cached paint
 * cannot differ from the fresh one in a field nobody remembered to map. `segments` arrives
 * as `unknown` from the API (it is the client's own render shape, round-tripped verbatim),
 * which is why the cast lives here rather than at each call site.
 */
function toTranscriptMessages(detail: { messages: any[] }): Message[] {
  return detail.messages.map((m: any) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    createdAt: new Date(m.createdAt).getTime(),
    segments: (m.segments as Segment[] | null) ?? undefined,
    provider: m.provider ?? undefined,
    model: m.model ?? undefined,
    tokens: m.tokens ?? undefined,
    latency: m.latency ?? undefined,
    outputTokens: m.outputTokens ?? undefined,
    ttftMs: m.ttftMs ?? undefined,
    // Recomputed rather than stored: TPS is a pure function of two values the row
    // already carries, so persisting it would be a third thing to keep in step for no gain.
    tps: tokensPerSecond(m.outputTokens ?? undefined, m.latency ?? 0),
  }))
}

/** One provider's model list, cached so a switch back is instant. */
/**
 * What `GET /chat/models` answers with.
 *
 * One request for every provider, because the picker already prefetched every provider - as N
 * requests, each of which needed a management permission the person reading chat does not
 * have. The models come from the same catalog the console's Models page writes, so a model
 * switched off there is absent here.
 */
interface PickerPayload {
  providers: { id: string; label: string }[]
  models: Record<string, ModelsPayload>
  /** The person's predefined groups: aliases the gateway resolves before routing. */
  aliases: { name: string; target: string; label: string; description: string | null }[]
}

interface ModelsPayload {
  models: string[]
  names: Record<string, string>
  limits: Record<string, number>
  thinking: Record<string, { reasoning: boolean; efforts: string[] }>
  modalities: Record<string, string[]>
}

interface Message {
  id: string
  role: "user" | "assistant"
  /** User messages only: exactly what they typed. Assistant turns use `segments`. */
  content: string
  createdAt: number
  /** Assistant only — the ordered thought / tool / text sequence. */
  segments?: Segment[]
  provider?: string
  model?: string
  tokens?: number
  latency?: number
  /** Output tokens only, so TPS is not flattered by a long prompt. */
  outputTokens?: number
  /** The cached part of this turn's prompt, for the context panel's hit rate. */
  cacheReadTokens?: number
  /** Output tokens per second over the whole request. */
  tps?: number
  /** Time to first visible token, in ms. */
  ttftMs?: number
}

let nextId = 0
const newId = () => `msg-${++nextId}`

/**
 * A file staged for the next message.
 *
 * `data` is base64 with no data-URL prefix, matching what the API expects. The
 * bytes are read once at pick time rather than at send time, so the size check
 * and the preview happen while the user is still looking at the control — not as
 * a surprise failure after they hit Send.
 */
interface PendingFile {
  id: string
  name: string
  size: number
  data: string
}

/**
 * Mirror of the server's per-file ceiling (`MAX_ATTACHMENT_BYTES`).
 *
 * Checked client-side so an oversized file is refused immediately with a clear
 * message, instead of after uploading megabytes that the API then rejects. The
 * server check remains authoritative — this is courtesy, not security.
 */
const MAX_FILE_BYTES = 20 * 1024 * 1024

/** One line of "what is this file and how big is it", for the chip. */
/**
 * A tool's display name.
 *
 * The wire name is an identifier (`web_search`, `mcp__github__create_issue`),
 * not something to show a person. The two gateway built-ins get their proper
 * names; an MCP tool is rendered as "Server · Tool" so the row says where it
 * came from; anything else is title-cased from its identifier.
 */
const TOOL_LABELS: Record<string, string> = {
  web_search: "Web Search",
  python: "Python",
}

function toolLabel(name: string): string {
  const known = TOOL_LABELS[name]
  if (known) return known
  const mcp = name.match(/^mcp__(.+?)__(.+)$/)
  const pretty = (value: string) =>
    value
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase())
  if (mcp) return `${pretty(mcp[1])} · ${pretty(mcp[2])}`
  return pretty(name)
}

function formatWindow(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return String(tokens)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Slash commands.
 *
 * Each one is handled locally in the composer rather than sent to the model:
 * these are controls, and a command that reached the model would be answered as
 * text rather than performed. `run` receives the page's own helpers, so a
 * command cannot do anything the UI does not already expose.
 */
interface SlashCommand {
  name: string
  description: string
}

const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", description: "Show the available commands" },
  { name: "new", description: "Start a new conversation" },
  { name: "clear", description: "Clear the messages in this view" },
  { name: "settings", description: "Open conversation settings" },
  { name: "history", description: "Toggle the history sidebar" },
  { name: "model", description: "Focus the model picker" },
]

/**
 * What is planned next.
 *
 * Kept in the `/help` overlay rather than the `+` menu: that menu is now a set of
 * working controls, and mixing live actions with inert ones in one list is how a
 * working item gets mistaken for a broken one. Listing the roadmap here keeps it
 * visible without implying any of it is clickable.
 *
 * Each entry is a real gap in the current feature set rather than a wish list:
 *  - **Edit / regenerate** — the transcript is append-only today.
 *  - **Prompt variables** — saved prompts paste verbatim, so one prompt cannot
 *    serve several cases.
 *  - **Branching** — regenerating from an earlier turn needs a tree; the flat
 *    `conversation_messages` table deliberately does not model one yet.
 *  - **Search history** — the sidebar groups by date but cannot find a thread by
 *    its content.
 *  - **Sharing** — conversations are strictly owner-scoped, so there is no way to
 *    hand one to a colleague.
 *  - **Compare models** — one prompt to several models side by side.
 *  - **Export** — download a transcript as Markdown or JSON.
 *  - **Model-written titles** — titles are the first 60 chars of the opening
 *    message; a summary would read better.
 */
const COMING_SOON: { title: string; description: string }[] = [
  { title: "Edit and regenerate", description: "Change an earlier message, or re-run the last reply" },
  { title: "Prompt variables", description: "One saved prompt with placeholders for many cases" },
  { title: "Conversation branching", description: "Explore another direction without losing the first" },
  { title: "Search history", description: "Find an old conversation by what was said in it" },
  { title: "Share a conversation", description: "Hand a thread to a colleague with a link" },
  { title: "Compare models", description: "Send one prompt to several models side by side" },
  { title: "Export transcripts", description: "Download a conversation as Markdown or JSON" },
  { title: "Model-written titles", description: "Summarise the thread instead of truncating the first line" },
]

/** Which command (if any) the composer text is currently invoking. */
function parseSlash(input: string): { name: string; rest: string } | null {
  // Only at the very start: a "/" mid-sentence is just a slash.
  const match = input.match(/^\/(\S*)\s?([\s\S]*)$/)
  if (!match) return null
  return { name: match[1].toLowerCase(), rest: match[2] }
}

/** Read a File into base64, stripping the data-URL prefix. */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(`Could not read "${file.name}".`))
    reader.onload = () => {
      const result = String(reader.result ?? "")
      // "data:<mime>;base64,<payload>" → "<payload>"
      const comma = result.indexOf(",")
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}

const PREVIEW_LENGTH = 180

/**
 * Output tokens per second.
 *
 * `outputTokens / (latencyMs/1000)` — an average over the WHOLE request, matching
 * the dashboard's Request Log exactly. It deliberately does NOT divide by the
 * post-first-token window: visible text arrives in a burst after a model's silent
 * reasoning phase, so that window can be tens of milliseconds and produced a
 * nonsensical ~1857 tok/s before it was corrected. Time-to-first-token is
 * reported separately instead.
 *
 * Returns undefined rather than 0 so a missing value renders as "-", not as a
 * real measurement of zero.
 */
function tokensPerSecond(outputTokens: number | undefined, latencyMs: number): number | undefined {
  if (!outputTokens || outputTokens <= 0 || latencyMs <= 0) return undefined
  return outputTokens / (latencyMs / 1000)
}

/**
 * Helper: append text to the turn's LAST text segment, or start a new one.
 *
 * Starting a new segment when the last one is not text is what keeps a
 * post-tool answer separate from a pre-tool one — the model's final reply does
 * not get appended to whatever it said before calling a tool.
 */
function appendText(segments: Segment[], text: string): Segment[] {
  const last = segments[segments.length - 1]
  if (last?.kind === "text") {
    return [...segments.slice(0, -1), { ...last, text: last.text + text }]
  }
  return [...segments, { kind: "text", key: `t${++nextId}`, text }]
}

/**
 * The user's own message: verbatim, never markdown-reinterpreted.
 *
 * The ai-elements Message pattern puts the user's text in a muted Bubble (the
 * docs' own example: `Bubble align="end" variant="muted"`), not a primary one.
 * The bubble is the only surface either side gets; the assistant answer is
 * plain text in the content column.
 */
function UserBubble({ msg }: { msg: Message }) {
  return (
    <Bubble align="end" variant="muted">
      <BubbleContent className="whitespace-pre-line">{msg.content}</BubbleContent>
    </Bubble>
  )
}

/**
 * The model's reasoning, as a Trace row (the Reasoning ai-element).
 *
 * Each row owns its collapse state, so expanding one never expands another —
 * that was the whole reason the previous version was a component rather than a
 * mapped list inside a single `<Collapsible>`. Closed by default, live or not:
 * the label announces that the model thought (and for how long) while the text
 * stays one click away, and nothing expands itself as a new turn arrives, which
 * is what made a long transcript jump.
 */
function ThoughtRow({ seg }: { seg: Extract<Segment, { kind: "thought" }> }) {
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={seg.live ? "running" : "pending"}>
          <TraceIcon>
            <Brain className="size-3.5" />
          </TraceIcon>
          <TraceTitle>{seg.live ? "Thinking…" : "Thought"}</TraceTitle>
          {seg.durationMs ? (
            <TraceDescription>{(seg.durationMs / 1000).toFixed(1)}s</TraceDescription>
          ) : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        {/*
          `whitespace-pre-wrap`: reasoning is raw tokens with no markdown contract,
          and models emit numbered asides and stray indentation that markdown would
          reflow into something they did not write.
        */}
        <div className="max-h-64 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed">
          {seg.text}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/**
 * A tool call, as a Trace row with a CodeBlock payload (the Tool ai-element).
 *
 * One row per call. The status is readable without expanding: a spinner while
 * the call is in flight, a green dot once it answered, a red line if it failed —
 * a failed call is the single most useful thing to see without clicking.
 */
/**
 * A file the turn produced, ready to download.
 *
 * Rendered from the artifact the tool returned (title, format, Markdown), so it survives a reload with
 * no storage of its own and no second model call: the download posts to `/export`, the same route the
 * footer's menu uses.
 */
function DocumentCard({ document }: { document: { title: string; format: string; markdown: string } }) {
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  if (document.format === "html") {
    return (
      <InteractiveHtml html={document.markdown} downloadName={`${document.title}.html`} />
    )
  }

  const save = async () => {
    setBusy(true)
    try {
      await downloadDocument(document)
      setDone(true)
      setTimeout(() => setDone(false), 1500)
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? err?.message ?? "The file could not be made.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex w-full items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-2.5">
      <FileText className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">
          {document.title}.{document.format}
        </p>
        <p className="text-[11px] text-muted-foreground">Ready to download</p>
      </div>
      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void save()}>
        {busy ? <Loader2 className="animate-spin" /> : done ? <Check /> : <Download />}
        {done ? "Saved" : "Download"}
      </Button>
    </div>
  )
}

function ToolRow({ seg }: { seg: Extract<Segment, { kind: "tool" }> }) {
  const pending = seg.ok === undefined

  return (
    /*
      Open by default. The row sits collapsed in the registry's Tool pattern,
      but here the payload IS the point of the feature: the person opted into
      letting the model run code, so the script and its output must be readable
      without a second click. The chevron still folds it away once read.
    */
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={pending ? "running" : seg.ok === false ? "error" : "pending"}>
          <TraceIcon>
            {pending ? (
              <Spinner className="size-3" />
            ) : (
              <span
                className={`size-1.5 rounded-full ${seg.ok ? "bg-emerald-500" : "bg-destructive"}`}
              />
            )}
          </TraceIcon>
          <TraceTitle>{toolLabel(seg.name)}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div className="space-y-2">
          {seg.args && seg.args !== "{}" && (
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="font-sans text-xs leading-relaxed">
                {prettyJson(seg.args)}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {seg.content !== undefined ? (
            /*
              Raw text: tool output is JSON, file contents or command output, and
              reflowing it would destroy its structure. It goes through the same
              CodeBlock as the arguments, so the two halves of a call read as one
              unit, and the copy button hands back the whole output even when the
              preview is truncated.
            */
            <CodeBlock size="sm">
              <CodeBlockHeader>
                <CodeBlockTitle>Result</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton value={seg.content} />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent
                wrap
                className="max-h-64 font-sans text-xs leading-relaxed text-muted-foreground"
              >
                {seg.content.slice(0, 4000)}
                {seg.content.length > 4000 ? "\n… truncated for display" : ""}
              </CodeBlockContent>
            </CodeBlock>
          ) : (
            <div className="text-xs text-muted-foreground">Running…</div>
          )}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** Pretty-print tool arguments, falling back to the raw string if unparseable. */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    // Arguments stream in fragments, so a partially-received string is normal.
    return raw
  }
}

/**
 * One piece of the model's visible output.
 *
 * The answer is PLAIN TEXT in the message column, not a bubble: the ai-elements
 * Message pattern gives the bubble to the user's message only, and a reply in
 * a bubble reads as a quotation rather than the conversation itself.
 *
 * Always the whole answer - no preview clamp and no "Show more". A transcript
 * that folds old replies hides the thing people scroll back for, and the cost
 * of rendering it in full is paid by memoization instead: `React.memo` here
 * plus `React.memo` on `AssistantTurn` means a streaming commit re-renders only
 * the turn that is actually changing, not every settled answer above it.
 */
const TextBubble = memo(function TextBubble({
  text,
  citations,
  messageId,
}: {
  text: string
  citations?: CitationIndex
  /** The turn, so a citation chip can scroll to its own source row. */
  messageId?: string
}) {
  return (
    <div className="min-w-0 max-w-full text-sm leading-relaxed">
      <Markdown content={stripTrailingSourceList(text)} citations={citations} messageId={messageId} />
    </div>
  )
})

/**
 * The actions under an assistant turn: copy, like, dislike, regenerate, share.
 *
 * Copy and Share are honest about what they can do: Share uses the Web Share
 * API where it exists (a phone) and falls back to the clipboard, because this
 * dashboard has no public conversation URL to hand out - inventing one would
 * promise a link that 404s.
 *
 * Like and Dislike are session-local: there is no feedback table on the
 * gateway, and a switch that silently writes nowhere would be worse than one
 * that visibly remembers your click for this visit.
 */
function MessageActions({
  text,
  disabled,
  onRegenerate,
}: {
  text: string
  disabled?: boolean
  onRegenerate?: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [shared, setShared] = useState(false)
  const [reaction, setReaction] = useState<"up" | "down" | null>(null)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  const share = async () => {
    const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> }
    if (nav.share) {
      try {
        await nav.share({ title: "Waypoint reply", text })
        return
      } catch {
        // The user dismissed the sheet; nothing to report.
        return
      }
    }
    try {
      await navigator.clipboard.writeText(text)
      setShared(true)
      setTimeout(() => setShared(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  return (
    <div className="flex items-center gap-0.5">
      <Button variant="ghost" size="icon-sm" aria-label="Copy" title={copied ? "Copied" : "Copy message"} onClick={copy}>
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
      <Button
        variant={reaction === "up" ? "secondary" : "ghost"}
        size="icon-sm"
        aria-label="Like"
        aria-pressed={reaction === "up"}
        title="Good answer"
        onClick={() => setReaction((r) => (r === "up" ? null : "up"))}
      >
        <ThumbsUp className="size-3.5" />
      </Button>
      <Button
        variant={reaction === "down" ? "secondary" : "ghost"}
        size="icon-sm"
        aria-label="Dislike"
        aria-pressed={reaction === "down"}
        title="Bad answer"
        onClick={() => setReaction((r) => (r === "down" ? null : "down"))}
      >
        <ThumbsDown className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Regenerate"
        title="Regenerate this answer"
        disabled={disabled}
        onClick={onRegenerate}
      >
        <RotateCcw className="size-3.5" />
      </Button>
      {/*
        The download sits with the other assistant actions: an answer that reads like a letter is
        meant to leave the chat as a file, and asking the model for the same text again to get one
        would be the wrong shape for the feature.
      */}
      <MessageExport markdown={text} />
      <Button variant="ghost" size="icon-sm" aria-label="Share" title={shared ? "Copied" : "Share"} onClick={share}>
        {shared ? <Check className="size-3.5" /> : <Share2 className="size-3.5" />}
      </Button>
    </div>
  )
}

/**
 * The two controls that make sense on text YOU wrote: copy it again, and share it.
 *
 * No like/dislike (that is feedback on an answer) and no regenerate (there is nothing to
 * regenerate). Edit is deliberately absent until the transcript can be rewritten: the
 * server appends messages and the client generates its own ids for a user turn, so an edit
 * would look saved and then reappear as the old text on the next load - the exact
 * "control that writes nowhere" this repo keeps finding.
 */
function UserMessageActions({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const [shared, setShared] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  const share = async () => {
    const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> }
    if (nav.share) {
      try {
        await nav.share({ title: "Waypoint prompt", text })
        return
      } catch {
        return
      }
    }
    try {
      await navigator.clipboard.writeText(text)
      setShared(true)
      setTimeout(() => setShared(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  return (
    <div className="flex items-center gap-0.5">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Copy prompt"
        title={copied ? "Copied" : "Copy prompt"}
        onClick={copy}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Share prompt"
        title={shared ? "Copied" : "Share prompt"}
        onClick={share}
      >
        {shared ? <Check className="size-3.5" /> : <Share2 className="size-3.5" />}
      </Button>
    </div>
  )
}

/**
 * The numbered sources of the turn, as a Trace of links (the Sources
 * ai-element).
 *
 * `web_search` answers with a numbered list, and the reply cites `[1]`, `[2]`;
 * the in-text chips stay where they are, and this list gives the whole set one
 * scannable place under the answer. Each row is an anchor wrapping a TraceLine,
 * which Trace styles for exactly that shape.
 */
function SourcesRow({ citations }: { citations: CitationIndex }) {
  const [open, setOpen] = useState(false)
  const entries = [...citations.entries()]
    .sort((a, b) => a[0] - b[0])
    .flatMap(([index, sources]) => {
      const src = primaryCitation(sources)
      return src ? [{ index, src }] : []
    })

  if (entries.length === 0) return null

  const first = entries.slice(0, 3)
  const count = entries.length

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="mt-1 flex w-full items-center gap-2 rounded-lg border border-border/60 p-2 text-start transition-colors hover:bg-muted/40"
      >
        <span className="flex shrink-0 -space-x-1.5" aria-hidden>
          {first.map(({ src }) => (
            <SiteFavicon
              key={src.url}
              href={src.url}
              className="size-5 rounded-full bg-background ring-2 ring-background"
            />
          ))}
          {count > first.length ? (
            <span className="flex size-5 items-center justify-center rounded-full bg-muted text-[9px] font-medium text-muted-foreground ring-2 ring-background">
              +{count - first.length}
            </span>
          ) : null}
        </span>
        <span className="min-w-0 flex-1 text-xs font-medium">
          {count} {count === 1 ? "Reference" : "References"}
        </span>
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
          Open
          <ChevronRight className="size-3.5" />
        </span>
      </button>

      {/*
        The house responsive dialog: a bottom drawer on a phone, a centred panel on a desktop. It owns
        the full list; the in-text chips keep their hover cards.
      */}
      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="flex h-[min(85dvh,32rem)] flex-col overflow-hidden p-0 sm:max-w-xl">
          <ResponsiveDialogHeader className="shrink-0 p-4 pb-2">
            <ResponsiveDialogTitle>
              {count} {count === 1 ? "Reference" : "References"}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-2 px-4 pb-6">
              {entries.map(({ index, src }) => (
                <ReferenceRow key={index} index={index} src={src} />
              ))}
            </div>
          </ScrollArea>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </>
  )
}

/**
 * One reference in the drawer: favicon and title while collapsed, then the page's own thumbnail,
 * description and actions when expanded. The preview is fetched only on expand, so the first paint of
 * the list costs no page reads.
 */
function ReferenceRow({ index, src }: { index: number; src: CitationSource }) {
  const [expanded, setExpanded] = useState(false)
  const { preview, loading } = usePagePreview(src.url, expanded)
  let host = src.url
  try {
    host = new URL(src.url).host
  } catch {
    // A malformed stored URL still renders; the host line just shows what was stored.
  }
  return (
    <div className="rounded-lg border border-border/60">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="flex w-full items-start gap-2 p-2.5 text-start transition-colors hover:bg-muted/40"
      >
        <SiteFavicon href={src.url} className="mt-0.5 size-5" />
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{src.title}</p>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {host} <span className="text-muted-foreground/60">[{index}]</span>
          </p>
        </div>
        <ChevronDown
          className={`mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      <div
        aria-hidden={!expanded}
        inert={!expanded}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
          expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="overflow-hidden">
          <div className="border-t border-border/60 p-2.5 pt-2">
            {loading ? (
              <Skeleton className="aspect-[16/9] w-full rounded-md" />
            ) : (
              <PreviewThumbnail src={preview?.image} />
            )}
            {!loading && preview?.description ? (
              <p className="mt-2 line-clamp-3 break-words text-[11px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                {preview.description}
              </p>
            ) : null}
            <CardActions href={src.url} className="mt-2.5" openLabel="Visit" />
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * An assistant turn: its segments in order, each on its own row.
 *
 * The process rows (thoughts, tool calls) render inside one `Trace` — the
 * Chain-of-Thought / Whole-Turn shape, ordered steps with per-row state — and
 * stay OUTSIDE the answer bubble, because they are process rather than reply
 * and inside a bubble they read as part of the answer.
 *
 * Memoized: `msg` keeps its object identity once a turn settles (the streaming
 * commit replaces only the turn being written), so a long transcript does not
 * re-parse every settled answer on each delta.
 */
const AssistantTurn = memo(function AssistantTurn({
  msg,
  waiting,
}: {
  msg: Message
  waiting: boolean
}) {
  const segments = msg.segments ?? []
  const process = segments.filter((seg) => seg.kind !== "text")
  /*
   * Documents belong to the ANSWER, not to the tool row that produced them. The artifact still
   * rides the tool segment (that is how it survives a reload), but it is painted after the text so
   * the person sees the file where the reply tells them to download it.
   */
  const documents = segments.flatMap((seg) =>
    seg.kind === "tool" && seg.document ? [{ key: seg.key, document: seg.document }] : [],
  )

  /*
   * The turn's citation lookup, built from its own tool results.
   *
   * Keyed on `segments` so it is built once per turn rather than once per
   * streamed delta.
   */
  const citations = useMemo(
    () =>
      buildCitationIndex(
        segments.flatMap((seg) => (seg.kind === "tool" && seg.content ? [seg.content] : [])),
      ),
    [segments],
  )

  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      {process.length > 0 && (
        <Trace className="w-full">
          {process.map((seg) => {
            if (seg.kind === "thought") return <ThoughtRow key={seg.key} seg={seg} />
            return <ToolRow key={seg.key} seg={seg} />
          })}
        </Trace>
      )}
      {segments
        .filter((seg): seg is Extract<Segment, { kind: "text" }> => seg.kind === "text")
        .map((seg) => (
          <TextBubble key={seg.key} text={seg.text} citations={citations} messageId={msg.id} />
        ))}
      {documents.map(({ key, document }) => (
        <DocumentCard key={key} document={document} />
      ))}
      <SourcesRow citations={citations} />
      {/*
        Before the first segment exists there is nothing to show, so an explicit
        wait row stands in. Without it a slow first token looks like the
        request did nothing at all.
      */}
      {waiting && segments.length === 0 && (
        <TraceLine status="running" className="w-fit">
          <TraceIcon>
            <Spinner className="size-3.5" />
          </TraceIcon>
          <TraceTitle>Thinking…</TraceTitle>
        </TraceLine>
      )}
    </div>
  )
})


/**
 * The jump rail: one tick per user message, on the right edge of the transcript.
 *
 * A long conversation is hard to navigate by scrolling, and the user's own
 * messages are the natural landmarks. Each tick jumps through the scroller's
 * own `scrollToMessage`, so the scroller keeps its bookkeeping (auto-scroll,
 * previous-item peek) instead of a raw `scrollIntoView` fighting it.
 *
 * The tick for the message you are CURRENTLY at is painted `bg-foreground`
 * (near-white in the dark theme) and taller, read from the scroller's own
 * `currentAnchorId` - the items carry `scrollAnchor` for user messages, so the
 * scroller already tracks which one the viewport sits under. Highlighting is
 * therefore scroll-spy, not a guess.
 *
 * Ticks are 36px tall on a phone and 24px on a pointer device: a 4px dot is
 * unhittable with a thumb, and the visual bar stays thin while the hit area
 * grows around it. Hovering a tick grows the bar (animated) and opens a
 * HoverCard with the message text, so a tick can be identified before jumping.
 */
function MessageJumpRail({ messages }: { messages: Message[] }) {
  const { scrollToMessage } = useMessageScroller()
  const { currentAnchorId } = useMessageScrollerVisibility()
  const users = messages.filter((m) => m.role === "user")
  if (users.length < 2) return null

  return (
    <div className="pointer-events-none absolute end-1 top-1/2 z-10 flex max-h-[70%] -translate-y-1/2 flex-col items-center justify-center gap-0.5 lg:end-3">
      {users.map((m) => {
        const active = m.id === currentAnchorId
        return (
          <HoverCard key={m.id}>
            <HoverCardTrigger
              render={
                <button
                  type="button"
                  onClick={() => scrollToMessage(m.id, { behavior: "smooth" })}
                  aria-label={`Jump to: ${m.content.slice(0, 40) || "message"}`}
                  aria-current={active ? "true" : undefined}
                  className="group/jump pointer-events-auto flex h-9 w-5 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-6 md:w-4"
                >
                  <span
                    className={cn(
                      "block w-1 rounded-full transition-all duration-200 ease-out",
                      active
                        ? "h-4 bg-foreground"
                        : "h-1.5 bg-muted-foreground/30 group-hover/jump:h-4 group-hover/jump:bg-foreground/70",
                    )}
                  />
                </button>
              }
            />
            <HoverCardContent side="left" align="center" className="w-72">
              <div className="line-clamp-6 whitespace-pre-wrap text-xs leading-relaxed">
                {m.content || "(attachment only)"}
              </div>
            </HoverCardContent>
          </HoverCard>
        )
      })}
    </div>
  )
}

/**
 * The Tools control: a menu on a desktop, a drawer on a phone.
 *
 * Three per-request capabilities, so the control is a small popup either way;
 * what changes is the shell. A menu anchored to a button at the very bottom edge
 * of a phone screen opens over the on-screen keyboard and is awkward to reach,
 * so touch gets a bottom drawer with snap points instead. The drawer's rows use
 * switches rather than menu checkboxes: a checkbox row is a menu part, and a
 * drawer is not a menu.
 */
function ToolsMenu({
  useMcp,
  setUseMcp,
  useSearch,
  setUseSearch,
  usePython,
  setUsePython,
}: {
  useMcp: boolean
  setUseMcp: (value: boolean) => void
  useSearch: boolean
  setUseSearch: (value: boolean) => void
  usePython: boolean
  setUsePython: (value: boolean) => void
}) {
  const isMobile = useIsMobile()

  /*
   * Icons are stored as COMPONENTS, not elements: a menu row wants a 14px glyph
   * beside 12px text, while a card in a drawer wants ~20px inside a 36px tile.
   * Storing one element would force one density on both shells.
   */
  const rows = [
    {
      key: "mcp",
      label: "MCP tools",
      hint: "Run registered MCP servers",
      Icon: Wrench,
      checked: useMcp,
      onChange: setUseMcp,
    },
    {
      key: "search",
      label: "Web search",
      hint: "Let the model search the web",
      Icon: Globe,
      checked: useSearch,
      onChange: setUseSearch,
    },
    {
      key: "python",
      label: "Python sandbox",
      hint: "Run short stdlib-only scripts",
      Icon: SquareTerminal,
      checked: usePython,
      onChange: setUsePython,
    },
  ]

  const trigger = (mobile: boolean) => (
    <InputGroupButton
      type="button"
      size={mobile ? "icon-sm" : "sm"}
      variant="outline"
      className={mobile ? "rounded-full" : "gap-1 rounded-full"}
      aria-label="Tools"
      title="MCP tools, web search and Python sandbox"
    />
  )

  if (isMobile) {
    return (
      <Drawer showSwipeHandle>
        <DrawerTrigger render={trigger(true)}>
          <Wrench />
        </DrawerTrigger>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Tools</DrawerTitle>
          </DrawerHeader>
          {/*
            One card per capability, spaced vertically: a drawer row inside a
            sheet reads as a list item, while a card reads as a switch you can
            hit with a thumb. The icon sits in its own muted tile so the three
            rows line up on the same left edge regardless of glyph width.
          */}
          {/*
            `pt-4` matches the header's own 16px padding, so the gap under the
            title equals the gaps around the cards. `bg-muted` rather than
            `bg-card`: in this theme `--card` and `--popover` are the SAME value,
            so a card painted `bg-card` inside a sheet is invisible - the docs'
            drawer examples use the muted surface for exactly this reason.
          */}
          <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 pt-4 pb-10">
            {rows.map((row) => (
              <label
                key={row.key}
                className="flex items-center gap-3 rounded-xl border border-border/60 bg-muted p-3"
              >
                <row.Icon className="size-6 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{row.label}</span>
                  <span className="block text-xs text-muted-foreground">{row.hint}</span>
                </span>
                <Switch checked={row.checked} onCheckedChange={row.onChange} aria-label={row.label} />
              </label>
            ))}
          </div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger(false)}>
        <Wrench />
        <span className="text-xs">Tools</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-xs text-muted-foreground">Tools</DropdownMenuLabel>
          {rows.map((row) => (
            <DropdownMenuCheckboxItem
              key={row.key}
              className="gap-2 text-xs"
              checked={row.checked}
              onCheckedChange={row.onChange}
            >
              <row.Icon className="size-3.5" />
              {row.label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The model picker: provider tabs, model cards, and thinking levels.
 *
 * Same two shells as Tools - a popover on a pointer device, a drawer on touch -
 * because a rich picker (tabs + a two-column grid + a segmented control) cannot
 * live inside a menu. The thinking levels come from models.dev: a model that
 * publishes `reasoning_options` effort values gets a segmented control, and a
 * model that does not gets no control at all rather than a dead one.
 */
function ModelMenu({
  provider,
  setProvider,
  model,
  setModel,
  models,
  aliases,
  modelNames,
  modelLimits,
  modelThinking,
  modelModalities,
  activeAccounts,
  thinking,
  setThinking,
  loading,
  onPrefetch,
}: {
  provider: string
  setProvider: (value: string) => void
  model: string
  setModel: (value: string) => void
  models: string[]
  /** The person's own predefined groups - aliases, which the gateway resolves before routing. */
  aliases: { name: string; target: string; label: string; description: string | null }[]
  modelNames: Record<string, string>
  modelLimits: Record<string, number>
  modelThinking: Record<string, { reasoning: boolean; efforts: string[] }>
  modelModalities: Record<string, string[]>
  activeAccounts: { provider: string }[]
  thinking: string
  setThinking: (value: string) => void
  /** A first-time fetch for this provider is in flight. */
  loading: boolean
  /** Warm the other providers' lists when the menu opens. */
  onPrefetch: () => void
}) {
  const isMobile = useIsMobile()
  const efforts = modelThinking[model]?.efforts ?? []
  const logo = provider ? providerLogos[toUrlName(provider)] : null

  /*
   * Animate the panel's height across a provider switch.
   *
   * CSS cannot do this on its own: the body's height is `auto`, and `auto` to
   * `auto` is not a value change, so `interpolate-size` has nothing to
   * interpolate and the popover snapped. Measuring the old height, pinning it,
   * then releasing it to the new one gives the transition a real pair of values
   * to animate between.
   */
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const lastHeight = useRef(0)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const next = el.getBoundingClientRect().height
    if (lastHeight.current > 0 && Math.abs(next - lastHeight.current) > 1) {
      el.style.height = `${lastHeight.current}px`
      el.style.transition = "none"
      void el.offsetHeight
      el.style.transition = "height 300ms cubic-bezier(0.22, 1, 0.36, 1)"
      el.style.height = `${next}px`
      const clear = () => {
        el.style.height = ""
        el.style.transition = ""
      }
      el.addEventListener("transitionend", clear, { once: true })
    }
    lastHeight.current = next
  }, [provider, loading, models.length])
  const fullName = model ? modelNames[model] ?? model : "Model"
  // Drop the family prefix ("DeepSeek V4.1 Flash" -> "V4.1 Flash"); a one-word
  // name is left alone rather than becoming empty.
  const words = fullName.split(" ")
  const shortModelName = words.length > 1 ? words.slice(1).join(" ") : fullName

  const trigger = (
    <InputGroupButton
      type="button"
      size="sm"
      variant="outline"
      className="max-w-44 gap-1.5 rounded-full"
      aria-label="Model"
      title="Provider and model"
    />
  )

  const body = (
    <div ref={bodyRef} className="flex flex-col gap-4">
      {/*
        Providers as individual buttons, not a segmented strip: they are five to
        ten separate destinations rather than one mutually-exclusive scale, and
        a wrapped row of buttons reads that way at any width.
      */}
      <div className="flex flex-wrap gap-1.5">
        {activeAccounts.map((account) => {
          const urlName = toUrlName(account.provider)
          const selected = provider === account.provider
          return (
            <Button
              key={account.provider}
              type="button"
              size="sm"
              variant={selected ? "secondary" : "outline"}
              aria-pressed={selected}
              onClick={() => {
                setProvider(account.provider)
                setModel("")
              }}
              className="gap-1.5 text-xs"
            >
              {providerLogos[urlName] && (
                <img
                  src={providerLogos[urlName]}
                  alt=""
                  className="size-3.5 object-contain dark:grayscale dark:brightness-0 dark:invert"
                />
              )}
              {providerLabels[urlName] ?? account.provider}
            </Button>
          )
        })}
      </div>

      {/*
        The person's predefined groups, when they have any.

        An alias is already a name for a model (optionally pinned to a provider), so a set of
        aliases IS a set of task groups - `fast` for a cheap model, `deep` for a reasoning one -
        and picking one is identical to picking the model it names, because the gateway resolves
        the alias before routing, capability narrowing and pricing. This is the whole mechanism:
        no second mapping, no scoring heuristic deciding what "complex" means, and the group
        stays editable in one place (Settings -> Aliases).
      */}
      {aliases.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <span className="px-0.5 text-[11px] font-medium text-muted-foreground">Your groups</span>
          <div className="flex flex-wrap gap-1.5">
            {aliases.map((entry) => (
              <Button
                key={entry.name}
                type="button"
                size="xs"
                variant={model === entry.name ? "secondary" : "outline"}
                aria-pressed={model === entry.name}
                title={entry.description ?? `Routes to ${entry.target}`}
                onClick={() => setModel(entry.name)}
                className="gap-1 text-xs"
              >
                <Sparkles className="size-3" />
                {entry.name}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Model cards, two per row. A first visit shows skeletons; a switch
          between already-loaded providers fades the new grid in. */}
      {loading ? (
        <div className="grid grid-cols-2 gap-2">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted p-2.5">
              <Skeleton className="h-3 w-3/4 rounded-sm" />
              <Skeleton className="h-2.5 w-1/3 rounded-sm" />
            </div>
          ))}
        </div>
      ) : models.length === 0 ? (
        <p className="px-1 py-4 text-center text-xs text-muted-foreground">No models for this provider.</p>
      ) : (
        /*
          The grid is the scroller, not the panel.
          
          On a desktop the popover was as tall as the provider's model list, so a provider
          with 30 models ran off the bottom of the window with no way to reach the last
          rows - the cards were simply cut off. Capping the GRID keeps the provider row and
          the thinking control in place while the models themselves scroll, which is also
          what makes a provider switch feel like a list changing rather than a panel
          resizing. `ScrollArea`, not a bare `overflow-y-auto`, for the same reason as every
          other list in the app.

          The cap is DESKTOP-only: on a phone the drawer already scrolls the whole body, and
          a second scroller inside it traps the pan - a finger that starts on the model grid
          moves the grid and cannot reach the thinking control below.
        */
        <ScrollArea viewportStyle={isMobile ? undefined : { maxHeight: "min(55vh, 30rem)" }}>
        <div
          key={provider}
          className="grid grid-cols-2 gap-2 pe-1 duration-200 animate-in fade-in-0 slide-in-from-bottom-1"
        >
          {models.map((id) => {
            const selected = model === id
            const window = modelLimits[id]
            const modalities = modelModalities[id] ?? []
            return (
              <button
                key={id}
                type="button"
                onClick={() => setModel(id)}
                aria-pressed={selected}
                className={cn(
                  "flex min-w-0 flex-col items-start gap-1 rounded-lg border p-2.5 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  selected
                    ? "border-primary/60 bg-primary/10"
                    : "border-border/60 bg-muted hover:bg-muted/70",
                )}
              >
                <span className="w-full truncate text-xs font-medium">{modelNames[id] ?? id}</span>
                <span className="flex w-full items-center gap-1.5 text-[10px] text-muted-foreground">
                  <span>{window ? formatWindow(window) : "no window"}</span>
                  {modalities.length > 0 && (
                    <span className="flex items-center gap-0.5" title={`Input: ${modalities.join(", ")}`}>
                      {modalities.map((modality) => {
                        const Icon =
                          modality === "image"
                            ? Image
                            : modality === "audio"
                              ? AudioLines
                              : modality === "video"
                                ? Video
                                : modality === "pdf"
                                  ? FileText
                                  : Type
                        return <Icon key={modality} className="size-3" />
                      })}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
        </ScrollArea>
      )}

      {/* Thinking levels, only for models that publish effort values. */}
      {efforts.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Thinking
          </span>
          {/*
            A grid, not a flex row. models.dev publishes up to seven efforts
            ("none" through "max"), which is wider than a phone: the row used to
            overflow and the last option sat outside the drawer with no way to
            scroll to it, so "Max" was unreachable. Four per line fits at any
            width and every option stays one tap away.
          */}
          <div
            role="tablist"
            aria-label="Thinking level"
            className="grid gap-1 rounded-lg bg-muted p-1"
            style={{ gridTemplateColumns: `repeat(${Math.min(efforts.length + 1, 4)}, minmax(0, 1fr))` }}
          >
            {["", ...efforts].map((value) => {
              const selected = thinking === value
              return (
                <button
                  key={value || "default"}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setThinking(value)}
                  className={cn(
                    "min-w-0 truncate rounded-md px-2 py-1.5 text-xs font-medium capitalize transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    selected
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {value || "Default"}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )

  if (isMobile) {
    return (
      <Drawer showSwipeHandle onOpenChange={(next) => next && onPrefetch()}>
        <DrawerTrigger render={trigger}>
          {logo ? (
            <img src={logo} alt="" className="size-3.5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
          ) : (
            <Boxes />
          )}
          {/*
            A phone has no room for "DeepSeek V4.1 Flash": the family prefix is
            dropped and the thinking level is appended in bold, so the control
            reads "V4.1 Flash High" - what you are talking to, and how hard it is
            thinking.
          */}
          <span className="truncate text-xs">{shortModelName}</span>
          <span className="shrink-0 text-xs font-semibold capitalize">{thinking || "Default"}</span>
        </DrawerTrigger>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Model</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10">{body}</div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Popover onOpenChange={(next) => next && onPrefetch()}>
      <PopoverTrigger render={trigger}>
        {logo ? (
          <img src={logo} alt="" className="size-3.5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
        ) : (
          <Boxes />
        )}
        <span className="truncate text-xs">{model ? modelNames[model] ?? model : "Model"}</span>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3">
        {body}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The "+" control: three attach tiles and the saved prompts.
 *
 * A popover on a desktop and a drawer on a phone, like Model and Tools. The
 * tiles are square cards with the icon above its label - Gallery, Camera, File -
 * because they are three ways to hand the model something, not a menu of
 * commands. Saved prompts live in their own card below them: they are a
 * different kind of thing (text you wrote earlier) and mixing the two in one
 * list is what made the old menu read as a wall of rows.
 */
function PlusMenu({
  onPickGallery,
  onPickCamera,
  onPickFile,
  prompts,
  onInsertPrompt,
  onSavePrompt,
}: {
  onPickGallery: () => void
  onPickCamera: () => void
  onPickFile: () => void
  prompts: { id: string; title: string; body: string }[]
  onInsertPrompt: (body: string) => void
  onSavePrompt: () => void
}) {
  const isMobile = useIsMobile()

  const tiles = [
    { key: "gallery", label: "Gallery", icon: <Image className="size-6" />, onClick: onPickGallery },
    { key: "camera", label: "Camera", icon: <Camera className="size-6" />, onClick: onPickCamera },
    { key: "file", label: "File", icon: <FileText className="size-6" />, onClick: onPickFile },
  ]

  const body = (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-2">
        {tiles.map((tile) => (
          <button
            key={tile.key}
            type="button"
            onClick={tile.onClick}
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted p-3 text-xs font-medium transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span className="text-muted-foreground">{tile.icon}</span>
            {tile.label}
          </button>
        ))}
      </div>

      {/*
        A section, not a second card.
        
        The prompts used to sit in their own bordered, tinted box inside the popover - a
        card within a card, with an all-caps label, for what is three more rows of the same
        thing the tiles above are. A rule and a heading separate it just as clearly without
        asking the eye to parse a nested frame, and the rows are the app's ordinary
        list-row: icon, title, hover.
      */}
      <div className="pt-2">
        <div className="mb-1 px-1.5 text-sm font-semibold text-foreground">Saved prompts</div>

        {prompts.length === 0 ? (
          /*
            The app's ordinary empty state, at this popover's scale.
            
            It was one grey sentence ("Nothing saved yet."), which is the shape every other
            list in this app stopped using: a dashed frame, an icon, a title and one line that
            says what the thing is FOR. `py-6` and no `EmptyContent` because the action - save
            the current text - is the row directly below, and a button inside the dashed box
            would duplicate it two lines later.
          */
          <Empty className="w-full border py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bookmark className="size-4" />
              </EmptyMedia>
              <EmptyTitle className="text-sm">No saved prompts</EmptyTitle>
              <EmptyDescription className="text-xs">
                Save text you retype often, then insert it with one click.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ScrollArea viewportStyle={{ maxHeight: "10rem" }}>
            <div className="flex flex-col">
              {prompts.map((prompt) => (
                <button
                  key={prompt.id}
                  type="button"
                  onClick={() => onInsertPrompt(prompt.body)}
                  title={prompt.body.slice(0, 120)}
                  className="flex items-center gap-2 rounded-md px-1.5 py-1.5 text-start text-xs transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <Bookmark className="size-3 shrink-0 text-muted-foreground" />
                  <span className="truncate">{prompt.title}</span>
                </button>
              ))}
            </div>
          </ScrollArea>
        )}

        {/*
          A button, not a sentence.
          
          "Save current text as a prompt" was a full-width row of running prose, so the eye read
          it as help text rather than as something to press, and it wrapped in the popover at
          the default width. "Save as prompt" beside the same plus glyph in the header says the
          same thing in two words and matches the section's own row height.
        */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onSavePrompt}
          className="mt-1 w-full justify-start gap-2 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
        >
          <Plus className="size-3 shrink-0" />
          Save as prompt
        </Button>
      </div>
    </div>
  )

  const trigger = (
    <InputGroupButton
      type="button"
      size="icon-sm"
      variant="outline"
      className="rounded-full"
      aria-label="More actions"
      title="Attach files and saved prompts"
    />
  )

  if (isMobile) {
    return (
      <Drawer showSwipeHandle>
        <DrawerTrigger render={trigger}>
          <Plus />
        </DrawerTrigger>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Attach</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10">{body}</div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Popover>
      <PopoverTrigger render={trigger}>
        <Plus />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3">
        {body}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The context panel: what the next message will send, and what this
 * conversation has used.
 *
 * The percentage and the ring are the same number the composer shows; the panel
 * adds the breakdown the composer has no room for. The system-prompt and tool
 * figures come from `GET /v1/chat/context` - the gateway assembles both, so it
 * is the only place that can count them - while the message figure is the
 * transcript's own sum.
 *
 * A popover on a desktop and a drawer on a phone, like the other composer
 * controls.
 */
function ContextMenu({
  usedTokens,
  contextLimit,
  contextRatio,
  contextTone,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  tools,
  mcp,
}: {
  usedTokens: number
  contextLimit: number
  contextRatio: number
  contextTone: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  tools: string[]
  mcp: boolean
}) {
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const [parts, setParts] = useState<{ systemPromptTokens: number; toolTokens: number } | null>(null)

  // Fetched on open, not on mount: the numbers depend on the toggles and change
  // as the caller edits their knowledge and skills.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    api
      .get("/v1/chat/context", {
        params: { tools: tools.join(","), ...(mcp ? { mcp: "1" } : {}) },
      })
      .then((res) => {
        if (cancelled) return
        const data = res.data?.data ?? {}
        setParts({
          systemPromptTokens: Number(data.systemPromptTokens ?? 0),
          toolTokens: Number(data.toolTokens ?? 0),
        })
      })
      .catch(() => {
        if (!cancelled) setParts({ systemPromptTokens: 0, toolTokens: 0 })
      })
    return () => {
      cancelled = true
    }
  }, [open, tools.join(","), mcp])

  const pct = contextLimit > 0 ? Math.round(contextRatio * 100) : null
  const cacheHit = inputTokens > 0 ? Math.round((cacheReadTokens / inputTokens) * 100) : null

  const body = (
    <div className="flex flex-col gap-4">
      {/* The window card: percentage, ring, and the breakdown line. */}
      <div className="rounded-xl border border-border/60 bg-muted p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-2xl font-semibold tabular-nums">
              {pct === null ? "-" : `${pct}%`}
            </div>
            <div className="text-xs text-muted-foreground">
              {contextLimit > 0
                ? `of ${formatWindow(contextLimit)} context`
                : "no context window reported"}
            </div>
          </div>
          <svg viewBox="0 0 40 40" className="size-12 -rotate-90" aria-hidden="true">
            <circle cx="20" cy="20" r="16" fill="none" strokeWidth="4" className="stroke-background" />
            <circle
              cx="20"
              cy="20"
              r="16"
              fill="none"
              strokeWidth="4"
              strokeLinecap="round"
              stroke="currentColor"
              className={contextTone}
              strokeDasharray={`${contextRatio * 100.53} 100.53`}
            />
          </svg>
        </div>
        {/*
          What the next message sends, by source. The system prompt and the tool
          definitions are the gateway's to count; the messages are this
          transcript's own total.
        */}
        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>
            System Prompt{" "}
            <span className="font-medium text-foreground">
              {formatWindow(parts?.systemPromptTokens ?? 0)}
            </span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Tools{" "}
            <span className="font-medium text-foreground">{formatWindow(parts?.toolTokens ?? 0)}</span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Messages{" "}
            <span className="font-medium text-foreground">{formatWindow(usedTokens)}</span>
          </span>
        </div>
      </div>

      {/* This conversation's usage. */}
      <div>
        <div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          This conversation
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[
            { label: "Total input", value: formatWindow(inputTokens) },
            { label: "Output", value: formatWindow(outputTokens) },
            { label: "Cache hit", value: cacheHit === null ? "-" : `${cacheHit}%` },
          ].map((stat) => (
            <div key={stat.label} className="rounded-xl border border-border/60 bg-muted p-3">
              <div className="text-lg font-semibold tabular-nums">{stat.value}</div>
              <div className="text-[11px] text-muted-foreground">{stat.label}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )

  const trigger = (
    <button
      type="button"
      aria-label="Context usage"
      title="Context usage"
      className="ms-auto flex items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <svg viewBox="0 0 20 20" className="size-5 -rotate-90" aria-hidden="true">
        <circle cx="10" cy="10" r="8" fill="none" strokeWidth="2.5" className="stroke-muted" />
        <circle
          cx="10"
          cy="10"
          r="8"
          fill="none"
          strokeWidth="2.5"
          strokeLinecap="round"
          className={contextTone}
          stroke="currentColor"
          strokeDasharray={`${contextRatio * 50.27} 50.27`}
        />
      </svg>
      <span className={cn("text-[11px] tabular-nums", contextTone)}>
        {contextLimit > 0
          ? contextRatio > 0 && contextRatio < 0.01
            ? "<1%"
            : `${pct}%`
          : "-"}
      </span>
    </button>
  )

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={setOpen} showSwipeHandle>
        <DrawerTrigger render={trigger} />
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Context</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10">{body}</div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={trigger} />
      <PopoverContent side="top" align="end" className="w-80 p-3">
        {body}
      </PopoverContent>
    </Popover>
  )
}

export default function QuickChat() {
  const { data: picker, isLoading } = useQuery({
    queryKey: ["chat-models"],
    queryFn: () => api.get("/chat/models").then((r) => r.data.data as PickerPayload),
    staleTime: 60_000,
  })
  /* The signed-in account, for the user row's avatar and name. */
  const { data: me } = useMe()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  /*
   * Which conversation this page is showing.
   *
   * Persisted so a refresh reopens the thread you were in rather than dropping
   * you into an empty one — that is the whole point of server-side history, and
   * a conversation you have to find again every reload is barely better than
   * none. `null` means "not started yet": the conversation row is created on the
   * first send, so browsing the page never litters the database with empty chats.
   */
  const [conversationId, setConversationId] = useLocalStorage<string | null>(
    "waypoint.quickchat.conversation",
    null,
  )
  /*
   * The sidebar owns the CLICK, the page owns the conversation.
   *
   * `ChatHistory` moved out of this page and into the chat sidebar, so selecting
   * a thread now happens outside the component that loads it. The id therefore
   * lives in a small shared store (`lib/conversation-selection.ts`) that both
   * subscribe to; `setConversationId` still mirrors it into localStorage so a
   * reload reopens the same thread.
   *
   * `revision` is what makes "New conversation" work from an already-empty page:
   * the id is null either way, so only the counter can tell the page that a
   * deliberate reset happened. Without it, clicking New after New would leave the
   * composer holding the previous draft.
   */
  const { activeId: selectedId, revision: selectionRevision } = useConversationSelection()
  const { toggleSidebar } = useSidebar()
  const qc = useQueryClient()
  const { data: conversation } = useConversation(conversationId)
  const createConversation = useCreateConversation()
  const appendMessages = useAppendMessages()
  const { data: prompts } = useSavedPrompts()
  const createPrompt = useCreatePrompt()
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** The `/help` overlay. */
  const [showHelp, setShowHelp] = useState(false)
  /*
   * Provider, model and the toggles are persisted; the MESSAGES are not.
   *
   * A refresh should not make you re-pick a model or re-enable Tools — but a
   * transcript belongs on the server (so it survives a different browser) rather
   * than in localStorage, where it would be per-browser, lost on a cache clear,
   * and out of step with the sidebar.
   */
  const [provider, setProvider] = useLocalStorage<string>("waypoint.quickchat.provider", "")
  const [model, setModel] = useLocalStorage<string>("waypoint.quickchat.model", "")
  const [models, setModels] = useState<string[]>([])
  // Display names from the catalog, keyed by model id. The id sent to the API is
  // not what a person recognises ("deepseek-v4-flash" vs "DeepSeek V4 Flash"),
  // so the picker shows the name and keeps the id only as the value.
  const [modelNames, setModelNames] = useState<Record<string, string>>({})
  /*
   * Context windows from the catalog, keyed by model id.
   *
   * The composer's ring needs a denominator, and the model's own limit is the
   * honest one: a model with 128k of context and one with 8k should not read the
   * same at 20k tokens used. `limit.context` is the models.dev spelling;
   * `context_length` is the OpenRouter one the API also emits.
   */
  const [modelLimits, setModelLimits] = useState<Record<string, number>>({})
  /*
   * Thinking support per model, straight from models.dev: `reasoning` says the
   * model can think, `reasoning_options` carries the effort values the provider
   * accepts (low / high / max for DeepSeek, for example). A model with no effort
   * values gets no level control at all.
   */
  const [modelThinking, setModelThinking] = useState<
    Record<string, { reasoning: boolean; efforts: string[] }>
  >({})
  /** Input modalities per model (text, image, audio...), for the card icons. */
  const [modelModalities, setModelModalities] = useState<Record<string, string[]>>({})
  /** True while a provider's list is being fetched for the first time. */
  const [modelsLoading, setModelsLoading] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  /**
   * Whether to let the gateway offer MCP tools to the model.
   *
   * Persisted, so a reload does not silently drop tools mid-session — the user's
   * explicit choice. Two things keep that safe:
   *
   *  - The default for a fresh browser is still **false**, so nothing opts in on
   *    someone's behalf.
   *  - The permission check and the per-server `invocable` switch are both
   *    server-side, so a stale `true` here cannot execute anything the operator
   *    has not already allowed. This flag only decides whether the REQUEST asks.
   */
  const [useMcp, setUseMcp] = usePersistedFlag("waypoint.quickchat.tools", false)
  /**
   * Let the model search the web for this conversation.
   *
   * Persisted like the Tools toggle, and safe for the same reason: it only
   * decides whether the REQUEST advertises the `web_search` tool. The gateway
   * runs the search, so a stale `true` cannot reach anything the operator has
   * not already configured. On by default: the chat is where people ask about
   * current things, and an off-by-default search made "Search for …" answer
   * "I cannot search" with nothing in the UI saying why.
   */
  const [useSearch, setUseSearch] = usePersistedFlag("waypoint.quickchat.search", true)
  /**
   * Let the model run short Python scripts in the gateway's sandbox container.
   *
   * Persisted like the other tool toggles, and safe for the same reason: it
   * only decides whether the REQUEST advertises the `python` tool. The script
   * runs in a dedicated container (stdlib only, no network, rlimits), so a
   * stale `true` cannot reach anything the operator has not deployed - an
   * instance without the sandbox reports that through the tool result itself.
   */
  const [usePython, setUsePython] = usePersistedFlag("waypoint.quickchat.python", false)
  /*
   * The thinking level for the next message: "" means the model's default.
   * Persisted with the other composer choices, and only ever sent as
   * `reasoning_effort` when the model publishes effort values.
   */
  const [thinking, setThinking] = useLocalStorage<string>("waypoint.quickchat.thinking", "")
  /**
   * Files staged for the next message.
   *
   * Held in memory only — never persisted, and deliberately. An attachment is
   * part of the message you are about to send, not a setting, and writing
   * document bytes into localStorage would leave a copy of the user's file on
   * disk after they thought it was gone. A refresh clears them, which is the
   * honest behaviour.
   */
  /*
   * Incognito: this turn is answered, and the prose is not saved.
   *
   * The usage row still lands (model, tokens, cost, status) so the turn is budgeted and countable;
   * no conversation and no message rows are written, so what was said cannot be read back. That
   * distinction is the button's whole text.
   *
   * The state lives in `lib/incognito-mode.ts` rather than here because the SIDEBAR and the theme both
   * read it: the conversation list is replaced by the private panel and the shell turns purple. Still
   * ephemeral - a reload ends the mode, which is what a person expects from "private".
   */
  const incognito = useIncognitoMode()
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([])
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /*
   * One hidden input serves all three attach tiles. `accept` and `capture` are
   * set on the element just before the click, so "Gallery" opens an image
   * picker, "Camera" asks the OS for the camera, and "File" accepts everything
   * the gateway can ingest.
   */
  const pickFile = (accept: string, capture?: string) => {
    const input = fileInputRef.current
    if (!input) return
    input.accept = accept || ".pdf,.docx,.txt,.md,.json,.csv,.html,.htm,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*,text/*"
    if (capture) input.setAttribute("capture", capture)
    else input.removeAttribute("capture")
    input.click()
  }
  const providerAnchor = useComboboxAnchor()

  /*
   * The provider list, from the picker's own read.
   *
   * It was `GET /accounts` filtered to `active` - the account table, gated on `accounts.view`
   * - which answered 403 for anyone without console permissions and left chat with no
   * providers at all. The picker payload carries the same fact: which providers have a live
   * account. `{ provider }` keeps the child components' prop shape.
   */
  const activeAccounts = useMemo(
    () => (picker?.providers ?? []).map((p) => ({ provider: p.id })),
    [picker],
  )

  /*
   * Context usage for the composer's ring.
   *
   * `used` is the sum of every turn's reported total tokens in this
   * conversation: the gateway bills each turn's input+output, and the context a
   * model sees is the conversation that produced them. `limit` is the model's
   * own context window; a user-set cap would win if one is ever added, which is
   * why the ratio is computed from a single `max` value rather than inlined.
   */
  const usedTokens = messages.reduce((sum, m) => sum + (m.tokens ?? 0), 0)
  const contextLimit = modelLimits[model] ?? 0
  const contextRatio = contextLimit > 0 ? Math.min(1, usedTokens / contextLimit) : 0
  const contextTone =
    contextRatio >= 0.8 ? "text-destructive" : contextRatio >= 0.5 ? "text-amber-500" : "text-emerald-500"
  const outputTokens = messages.reduce((sum, m) => sum + (m.outputTokens ?? 0), 0)
  const inputTokens = Math.max(0, usedTokens - outputTokens)
  const cacheReadTokens = messages.reduce((sum, m) => sum + (m.cacheReadTokens ?? 0), 0)


  /**
   * Logo for the live-event row, taken from the provider being streamed to.
   *
   * The live row mirrors an assistant row — avatar included — so it reads as
   * "the reply that is arriving" rather than a detached status line.
   */

  /*
   * Models per provider, cached in a ref.
   *
   * Switching providers used to refetch every time, and the drawer sat on the
   * old list (or an empty one) while the request was in flight - which is what
   * read as "slow". A payload is now kept per provider: a switch back is
   * instant, a first visit shows skeleton cards, and the menu prefetches the
   * other providers the moment it opens so most switches are already warm.
   */
  const modelsCache = useRef(new Map<string, ModelsPayload>())

  const applyModels = (payload: ModelsPayload) => {
    /*
     * Names MERGE; everything else replaces.
     *
     * A transcript spans providers - one conversation can hold a Groq turn and a Codex
     * turn - while the picker only ever shows the selected provider's list, so replacing
     * is right for the models array and for the limits/thinking/modalities maps (they
     * describe the model being chosen right now).
     *
     * Replacing the NAME map was a bug with a confusing symptom: after a switch, every
     * message from the OTHER provider fell back to its raw id, so a Groq answer read
     * "openai/gpt-oss-120b" and, one switch later, the Codex answer read "gpt-5.6-luna".
     * Which row showed an id depended on what was selected, which is exactly what was
     * reported. Merging means a name learned once stays learned.
     *
     * An id shared by two providers keeps the last name seen. That is a stale label at
     * worst, and the header names the provider beside it; a raw id on every foreign turn
     * is the bigger wrong.
     */
    setModelNames((prev) => ({ ...prev, ...payload.names }))
    setModelLimits(payload.limits)
    setModelThinking(payload.thinking)
    setModelModalities(payload.modalities)
    setModels(payload.models)
    /*
     * A PERSISTED model can outlive its own routability - a provider renames
     * ids, or an account stops syncing. The functional form reads the CURRENT
     * value without adding `model` to the effect's dependencies, which would
     * otherwise refetch the list on every selection change.
     */
    setModel((prev) => (prev && !payload.models.includes(prev) ? "" : prev))
  }

  /*
   * A PERSISTED provider can outlive its tab.
   *
   * The API drops a provider with no selectable models, so a saved `waypoint.quickchat.provider` may
   * name one that is no longer offered - and the picker would then highlight nothing while the composer
   * kept a model from it. Fall back to the first provider that exists, once the payload has arrived.
   */
  useEffect(() => {
    const ids = (picker?.providers ?? []).map((entry) => entry.id)
    if (ids.length === 0) return
    if (!ids.includes(provider)) setProvider(ids[0]!)
  }, [picker, provider, setProvider])

  /*
   * Reading a provider's models is now a lookup, not a request.
   *
   * `GET /providers/:provider/models` needed `models.view`, so a Chat-only role got a 403 and
   * an empty picker; `/chat/models` answers every provider at once behind authentication
   * alone. The cache, the merge rules and the call sites stay as they were - only the source
   * changed - because they encode the behaviour that was already right (a name learned once
   * stays learned, a persisted model that lost its routability is cleared).
   */
  const fetchModels = async (target: string): Promise<ModelsPayload | null> => {
    const payload = picker?.models?.[target]
    return payload && payload.models.length > 0 ? payload : null
  }

  /** Warm the cache for every connected provider, once, when the menu opens. */
  const prefetchModels = () => {
    for (const account of activeAccounts) {
      const target = account.provider
      if (modelsCache.current.has(target)) continue
      void fetchModels(target).then((payload) => {
        if (!payload) return
        modelsCache.current.set(target, payload)
        /*
         * Also learn the NAMES, even though the picker is showing another provider's list.
         *
         * This is the half that makes the transcript correct: a conversation can hold
         * turns from providers the user has not selected, and their display names arrive
         * with this prefetch. Caching the payload without merging its names left the
         * badge showing a raw id until that provider was actually selected.
         */
        setModelNames((prev) => ({ ...prev, ...payload.names }))
      })
    }
  }

  /*
   * Learn every connected provider's model names as soon as the accounts are known.
   *
   * The transcript needs them, not the picker: an old conversation can hold turns from
   * providers that are not currently selected, and without this their badges read as raw
   * ids until the user happens to open the model menu (which prefetches the same payloads).
   * `prefetchModels` skips anything already cached, so this is a one-shot per session.
   */
  useEffect(() => {
    if (activeAccounts.length > 0) prefetchModels()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- prefetchModels is idempotent
  }, [activeAccounts.length])

  useEffect(() => {
    if (!provider) {
      setModels([])
      setModelLimits({})
      setModelThinking({})
      setModelModalities({})
      setModelsLoading(false)
      return
    }

    const cached = modelsCache.current.get(provider)
    if (cached) {
      applyModels(cached)
      setModelsLoading(false)
      return
    }

    let cancelled = false
    setModelsLoading(true)
    void fetchModels(provider).then((payload) => {
      if (cancelled) return
      if (payload) {
        modelsCache.current.set(provider, payload)
        applyModels(payload)
      } else {
        setModels([])
        setModelLimits({})
        setModelThinking({})
        setModelModalities({})
      }
      setModelsLoading(false)
    })
    return () => {
      cancelled = true
    }
    /*
     * `picker` is a dependency because the list now arrives with the payload rather than from
     * a per-provider request: without it, a page that restores a persisted model on load would
     * run this effect once against an empty cache and never again, leaving the picker blank
     * until the reader re-picked a provider.
     */
  }, [provider, picker])

  const modelLabel = (id: string) => modelNames[id] ?? id

  /*
   * Follow the sidebar's selection.
   *
   * Skipped on the very first run: `selectionRevision` starts at 0 with a null
   * id, and applying that would wipe the conversation restored from localStorage
   * before the user has touched anything. From the first click onward, the store
   * is the intent and the persisted id follows it — including `null`, which is
   * "start a new conversation" and therefore also clears the composer draft and
   * any staged files, since they belonged to the thread being left.
   */
  const lastSelectionRef = useRef(0)
  useEffect(() => {
    if (selectionRevision === lastSelectionRef.current) return
    lastSelectionRef.current = selectionRevision

    setConversationId(selectedId)
    if (selectedId === null) {
      setInput("")
      setPendingFiles([])
      setMessages([])
    }
  }, [selectionRevision, selectedId, setConversationId])

  /*
   * A reload restores `conversationId` from localStorage, but the shared selection store starts empty,
   * so the transcript was open while every sidebar row painted unselected. Adopt the restored id once,
   * unless the store already carries an intent (revision > 0).
   */
  useEffect(() => {
    if (selectionRevision !== 0 || !conversationId) return
    setActiveConversation(conversationId)
  }, [selectionRevision, conversationId])

  /*
   * The row a new conversation is created from exists before its first run has written a message.
   * Reading it while that run is in flight returns an empty (or prompt-only) copy, which would
   * blank the optimistic turn for the first second after Send.
   */
  const newConversationRef = useRef<string | null>(null)

  /*
   * Entering incognito is a NEW CHAT: the transcript on screen belongs to the saved thread it was read
   * from, and carrying it into an unlogged turn would silently send history the mode promised not to
   * keep. Leaving discards the private transcript and returns to the saved thread that was open when
   * private mode began; the return id lives in `incognito-mode` so a detour through a settings route
   * does not forget it.
   */
  const lastIncognitoRef = useRef(incognito)
  useEffect(() => {
    if (lastIncognitoRef.current === incognito) return
    lastIncognitoRef.current = incognito
    setMessages([])
    setInput("")
    setPendingFiles([])

    if (incognito) {
      rememberIncognitoReturn(conversationId)
      setConversationId(null)
      setActiveConversation(null)
      return
    }

    const previous = takeIncognitoReturn()
    setConversationId(previous)
    setActiveConversation(previous)
  }, [incognito, conversationId, setConversationId])

  /*
   * Hydrate the transcript from the stored conversation.
   *
   * Runs whenever the loaded conversation changes — switching threads, or a
   * refresh restoring the saved id. `segments` comes back as `unknown` from the
   * API (it is the client's own render shape, round-tripped verbatim), so it is
   * cast here at the one place that owns the type rather than widening it in the
   * hook.
   */
  useEffect(() => {
    if (!conversation) return
    if (conversation.id === newConversationRef.current) return
    /*
     * Merge, do not replace: the server only learns which provider served a turn when the turn
     * FINISHES (it is the router's decision and it arrives on the terminal event), so a hydration
     * that lands mid-run carries `provider: null` for the message being written. Replacing the
     * transcript wholesale dropped the attribution the client already had, and the bubble that
     * said "Groq" while thinking flipped to the fallback "AI" the moment the new conversation
     * loaded - which is exactly the first second after sending.
     *
     * Only the attribution is merged (provider and model): content, segments and measurements stay
     * the server's, because those are what a poll or another device wrote.
     */
    setMessages((previous) => mergeAttribution(toTranscriptMessages(conversation), previous))
  }, [conversation])

  /*
   * Paint from THIS device first.
   *
   * A transcript the device has already seen should not wait on a round trip to be
   * re-rendered, and the server copy replaces it the moment it arrives (the effect above
   * runs on `conversation`, which is exactly that moment). Guarded on `!conversation` so a
   * slow read cannot overwrite fresher data with older.
   */
  useEffect(() => {
    if (!conversationId || conversation) return
    let cancelled = false
    void readCachedConversation(conversationId).then((cached) => {
      if (cancelled || !cached?.detail) return
      setMessages(toTranscriptMessages(cached.detail as never))
    })
    return () => {
      cancelled = true
    }
  }, [conversationId, conversation])

  /*
   * A run can be in flight when this page loads - the tab was reloaded, or this is another
   * device. The transcript already shows whatever the server has written; asking for the
   * active run is what makes it keep filling in instead of freezing mid-sentence.
   *
   * Guarded on `isStreaming` so the tab that STARTED the run (which is already polling)
   * does not start a second watcher on the same message.
   */
  /*
   * The last answer was cut off: the newest run ended without finishing, and there is text to
   * continue from. Only `interrupted` and a failed run with partial text qualify - a run that never
   * produced a word leaves nothing to continue, and its retry button is the right control.
   */
  const lastRun = conversation?.lastRun ?? null
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")
  const cutOff =
    !isStreaming && lastRun && lastRun.status !== "done" && lastRun.status !== "running" && lastAssistant?.content.trim()
      ? lastRun
      : null

  const resumedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!conversationId || isStreaming) return
    if (resumedRef.current === conversationId) return
    resumedRef.current = conversationId
    let cancelled = false
    void api
      .get(`/conversations/${conversationId}/runs/active`)
      .then((r) => r.data.data as { id: string; messageId: string } | null)
      .then(async (run) => {
        if (cancelled || !run?.id) return
        setIsStreaming(true)
        try {
          await watchRun(conversationId, run.id, run.messageId)
        } finally {
          setIsStreaming(false)
        }
      })
      .catch(() => {
        // A conversation with no runs, or an older gateway: nothing to resume.
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, isStreaming])



  /*
   * Start a fresh conversation. Nothing is created until the first message.
   *
   * Routed through the shared store rather than set locally: the sidebar is the
   * other reader of "which conversation is open", and a page-only reset would
   * leave its active row highlighted on the thread you just left.
   */
  const startNewConversation = () => {
    setActiveConversation(null)
  }

  /** Switch to a stored conversation. */
  const openConversation = (id: string) => {
    if (id === conversationId) return
    setActiveConversation(id)
    // Cleared immediately so the previous thread's messages cannot flash while
    // the new one loads.
    setMessages([])
  }

  /**
   * Run a slash command.
   *
   * Returns true when the input WAS a command, so the caller knows not to send
   * it as a message. An unknown command also returns true and says so — sending
   * "/hepl" to the model would produce a confusing answer about a typo rather
   * than telling the user the command does not exist.
   */
  const runCommand = (raw: string): boolean => {
    const parsed = parseSlash(raw)
    if (!parsed) return false

    switch (parsed.name) {
      case "help":
        setShowHelp(true)
        return true
      case "new":
        startNewConversation()
        return true
      case "clear":
        setMessages([])
        return true
      case "settings":
        setSettingsOpen(true)
        return true
      case "history":
        /*
         * The history is the app sidebar now, so this toggles THAT rather than a
         * panel inside the page. Same shortcut, same meaning ("show or hide the
         * conversation list"), one implementation of the sidebar.
         */
        toggleSidebar()
        return true
      case "model":
        // Focus rather than pick: the user still chooses, this only saves a click.
        document.querySelector<HTMLInputElement>('input[placeholder="Model"], input[placeholder="No models"]')?.focus()
        return true
      default:
        toast.error(`Unknown command: /${parsed.name}. Try /help.`)
        return true
    }
  }

  /**
   * Save a completed turn to the active conversation.
   *
   * Creates the conversation on the FIRST turn if one does not exist yet, so
   * merely visiting the page never writes an empty chat to the database.
   *
   * A storage failure is reported but swallowed: the user already has their
   * answer on screen, and throwing here would replace a good reply with an error
   * toast. The transcript staying in memory for this session is an acceptable
   * degradation, and saying so is better than pretending it saved.
   */
  /**
   * Watch a run to completion, writing the server's copy into the transcript.
   *
   * Separate from `runTurn` because a RELOAD needs it too: the answer is still being
   * written by the API whether or not this tab started it, so any client that finds an
   * active run resumes here rather than showing a frozen half-answer.
   *
   * Polling, not a socket: a poll survives a reload, a sleeping phone and a proxy that
   * buffers, which is the whole reason the work moved to the server. The ceiling is a stop
   * for an orphaned loop, not a timeout on the answer.
   */
  const watchRun = async (id: string, runId: string, messageId: string) => {
    const started = Date.now()
    const deadline = started + 10 * 60_000
    let status = "running"
    let latest: { message: { content: string } | null } | null = null

    while (status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const run = (await api.get(`/conversations/${id}/runs/${runId}`)).data.data as {
        status: string
        error: string | null
        model: string | null
        provider: string | null
        message: {
          content: string
          segments: unknown
          tokens: number | null
          outputTokens: number | null
          latencyMs: number | null
          ttftMs: number | null
        } | null
      }
      status = run.status
      latest = run
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== messageId
            ? m
            : {
                ...m,
                content: run.message?.content ?? "",
                segments: normaliseRunSegments(run.message?.segments),
                ...(run.model ? { model: run.model } : {}),
                ...(run.provider ? { provider: run.provider } : {}),
                ...(run.message?.tokens ? { tokens: run.message.tokens } : {}),
                ...(run.message?.outputTokens ? { outputTokens: run.message.outputTokens } : {}),
                ...(run.message?.latencyMs ? { latency: run.message.latencyMs } : {}),
                ...(run.message?.ttftMs ? { ttftMs: run.message.ttftMs } : {}),
              },
        ),
      )
      if (status !== "running" && run.error) toast.error(run.error)
    }

    /*
     * The answer arrived while the user was elsewhere. A run finishes on the server whether
     * or not this tab was watching, so the one thing the tab can still do is say so.
     */
    if (userIsLookingElsewhere()) {
      notifyAnswerReady({
        title: conversation?.title ?? "Waypoint",
        body: (latest?.message?.content ?? "").slice(0, 160) || "The answer is ready.",
        onClick: () => window.focus(),
      })
    }

    qc.invalidateQueries({ queryKey: ["conversations"] })
    qc.invalidateQueries({ queryKey: ["conversation", id] })
  }

  /**
   * Run one turn: the server generates, this tab watches.
   *
   * The answer used to be streamed from `/v1/chat/completions` into this component's state
   * and written to the transcript afterwards, which meant a refresh lost it and a second
   * device could never see it. A run is owned by the API (see
   * `apps/api/src/services/conversation-run.ts`): this posts the turn, then polls the run
   * and renders whatever the server has written so far.
   *
   * What the client no longer does: parse SSE, accumulate segments, or decide when the
   * turn is finished. What it still does: show the user's own prompt immediately, and poll
   * fast enough that the answer reads as a stream (500ms) without a socket per tab.
   */
  const runTurn = async (args: {
    text: string
    files: PendingFile[]
    fileSummaries: { name: string; size: number }[]
    history: Message[]
    /**
     * Regenerate: the prompt is already in the saved conversation, so the server must NOT
     * append it again - that would file the same question twice.
     */
    assistantOnly?: boolean
  }) => {
    const { files, fileSummaries, history, assistantOnly } = args
    setIsStreaming(true)
    const started = Date.now()
    const pendingId = `pending-${started}`
    const providerName = provider ?? ""
    const modelId = model ?? ""
    const incognitoTurn = incognito && !!modelId

    /*
     * The optimistic pair, same as the persisted path: the answer's card exists before the model
     * has produced anything, and the deltas land in it.
     */
    const pendingMessage: Message = {
      id: pendingId,
      role: "assistant",
      content: "",
      createdAt: Date.now(),
      ...(providerName ? { provider: providerName } : {}),
      ...(modelId ? { model: modelId } : {}),
      segments: [],
    }

    /*
     * Incognito never touches the conversation routes: no row is created, nothing is appended, and
     * the transcript lives in this component's state until the page is left. `streamIncognito` posts
     * to `/chat/incognito`, which keeps the tool switches but writes no transcript.
     */
    if (incognitoTurn) {
      setMessages([...history, pendingMessage])
      const abort = new AbortController()
      try {
        await streamIncognito({
          model: modelId,
          messages: history.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
          webSearch: useSearch,
          mcp: useMcp,
          python: usePython,
          signal: abort.signal,
          onText: (delta) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === pendingId ? { ...m, content: m.content + delta } : m)),
            ),
        })
      } catch (err: any) {
        if (err?.name !== "AbortError") toast.error(err?.message ?? "The answer could not be generated")
      } finally {
        setIsStreaming(false)
      }
      return
    }

    try {
      let id = conversationId
      if (!id) {
        const created = await createConversation.mutateAsync()
        id = created.id
        newConversationRef.current = id
        setConversationId(id)
        setActiveConversation(id)
      }

      /*
       * The optimistic pair: the prompt (already rendered by the caller) plus an empty
       * assistant turn, so the card and its spinner exist before the model has produced
       * anything. Both ids are replaced by the server's as soon as the run answers.
       */
      const userMessageId = history[history.length - 1]?.id
      setMessages([...history, pendingMessage])

      const res = await api.post(`/conversations/${id}/runs`, {
        request: {
          model,
          messages: history.map((m) => ({ role: m.role, content: m.content })),
          ...(useMcp ? { mcp: true } : {}),
          ...(useSearch ? { webSearch: true } : {}),
          ...(usePython ? { python: true } : {}),
          ...(thinking ? { thinking } : {}),
        },
        ...(files.length ? { attachments: fileSummaries } : {}),
        ...(assistantOnly ? { appendUser: false } : {}),
      })
      const { runId, messageId, userMessageId: savedPromptId } = res.data.data as {
        runId: string
        messageId: string
        userMessageId: string | null
      }

      setMessages((prev) =>
        prev.map((m) => {
          if (m.id === pendingId) return { ...m, id: messageId }
          if (savedPromptId && m.id === userMessageId) return { ...m, id: savedPromptId }
          return m
        }),
      )

      await watchRun(id, runId, messageId)

      qc.invalidateQueries({ queryKey: ["conversations"] })
      qc.invalidateQueries({ queryKey: ["conversation", id] })
    } catch (err: any) {
      // The optimistic assistant row is removed: an empty card with a spinner that will
      // never fill is worse than the error it is standing in for.
      setMessages((prev) => prev.filter((m) => m.id !== pendingId))
      toast.error(err?.response?.data?.error?.message ?? err?.message ?? "The answer could not be generated")
    } finally {
      newConversationRef.current = null
      setIsStreaming(false)
    }
  }


  /**
   * Ask for the rest of an answer that stopped.
   *
   * A model cannot be resumed where it stopped - the upstream stream is gone - so "continue" is a
   * NEW turn whose history ends with the partial answer and whose prompt says not to repeat it. That
   * is the only mechanism that actually works across a restart, and it is invisible to the reader:
   * one click, and the words they already have stay in place.
   */
  const continueAnswer = async () => {
    if (!lastAssistant) return
    const prompt = "Continue from where you stopped. Do not repeat what you already wrote."
    const userMessage: Message = { id: newId(), role: "user", content: prompt, createdAt: Date.now() }
    const history = [...messages, userMessage]
    setMessages(history)
    await runTurn({ text: prompt, files: [], fileSummaries: [], history })
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    /*
     * Commands are handled BEFORE the send guard. Sent with no provider selected,
     * `/help` must still work — refusing it because no model is chosen would make
     * the one command you need when stuck the one you cannot run.
     */
    if (runCommand(input)) {
      setInput("")
      return
    }

    /*
     * Architects' note: incognito takes plain text only. Refusing here rather than dropping the
     * attachment silently keeps the promise visible - a file that vanished without a word would look
     * like a bug in the upload, not like a rule of the mode.
     */
    if (incognito && pendingFiles.length > 0) {
      toast.error("Incognito is plain chat. Remove the attachment or turn incognito off.")
      return
    }

    // A message with only files and no text is legitimate ("what is this?"),
    // so the text field is not required when something is attached.
    if ((!input.trim() && pendingFiles.length === 0) || !provider || !model || isStreaming) return

    const text = input.trim()
    const files = pendingFiles
    /*
     * Only the NAME and size are kept for history.
     *
     * The extracted text was already folded into the request that is about to be
     * answered, and storing document contents would mean retaining a copy of the
     * user's file indefinitely for no functional gain — the transcript only needs
     * to record that a file was attached.
     */
    const fileSummaries = files.map((f) => ({ name: f.name, size: f.size }))

    const userMessage: Message = { id: newId(), role: "user", content: text, createdAt: Date.now() }
    const history = [...messages, userMessage]
    setMessages(history)
    setInput("")
    // Cleared immediately: the files are captured in `files` above, and leaving
    // them staged would attach them again to the next message too.
    setPendingFiles([])

    await runTurn({ text, files, fileSummaries, history })
  }

  /**
   * Re-run an assistant turn from its own prompt.
   *
   * The turn is replaced in the transcript: everything from the prompt onward is
   * dropped before the new answer streams in, so the old answer does not sit
   * above the new one. Attachments are not re-sent — the extracted text is not
   * retained (see `persistTurn`), and re-uploading bytes the user already sent
   * would be a surprise.
   */

  const handleRegenerate = async (assistantMsg: Message) => {
    if (isStreaming) return
    const idx = messages.findIndex((m) => m.id === assistantMsg.id)
    if (idx < 0) return

    // The prompt that produced this turn: nearest user message BEFORE it.
    let userIdx = -1
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        userIdx = i
        break
      }
    }
    if (userIdx < 0) return

    const prompt = messages[userIdx]
    const history = messages.slice(0, userIdx + 1)
    setMessages(history)
    await runTurn({
      text: prompt.content,
      files: [],
      fileSummaries: [],
      history,
      assistantOnly: true,
    })
  }

  if (isLoading) {
    return (
      // Same bounded column as the loaded state, so the skeleton occupies the
      // region the real content will and nothing jumps when accounts arrive.
      <div className="flex h-full min-h-0 flex-col">
        <Skeleton className="h-10 w-full mb-4" />
        <Skeleton className="flex-1 w-full" />
      </div>
    )
  }

  return (
    /*
     * The composer is ALWAYS bottom-aligned, in both states.
     *
     * Structure, not arithmetic: every branch above the composer carries `flex-1`
     * so it absorbs the free space and the composer is pushed to the bottom edge.
     * The container itself is a bounded flex column.
     *
     * The height comes from `h-full`, which resolves because Layout's wrapper is
     * itself `h-full` (a definite height) rather than `min-h-full`. It used to be
     * `min-h-full` — a floor, not a cap — so the wrapper grew with content, a
     * percentage-height child inherited that growth, and a long conversation
     * pushed the composer 8.2M px down the page.
     *
     * Do NOT reintroduce viewport arithmetic here (`calc(100dvh - Npx)`). It was
     * tried: every version was off by the shell's exact chrome (48px header + 32px
     * wrapper padding), and being 8-16px wrong put a scrollbar back on the page.
     * The layout knows its own height — inherit it instead of recomputing it.
     */
    /*
     * The conversation column only. The history was a `ResizablePanel` here, and
     * it is now the app sidebar (`components/chat-sidebar.tsx`), so chat owns one
     * column instead of a split. That removes the drag arithmetic along with the
     * panel: the sidebar already has its own width and its own collapse control,
     * and keeping a second, page-local notion of "how wide is the history" would
     * be two answers to one question.
     */
    <div className="flex h-full min-h-0 flex-col">
      {/*
        In the app header, beside the notification bell: the mode belongs to the whole page, and the
        composer's own row is already crowded. The label is the words, not an icon alone - "off" and
        "on" are the difference between a logged turn and an unlogged one, and a bare eye glyph does
        not say which one you are in.
      */}
      <PageHeaderActions>
        <Button
          type="button"
          size="sm"
          variant={incognito ? "default" : "ghost"}
          aria-pressed={incognito}
          onClick={(event) => {
            // The circle expands from this button: the mode change started there.
            toggleIncognito(event.currentTarget)
          }}
          className="gap-1.5"
        >
          <VenetianMask className="size-4" />
          Incognito
        </Button>
      </PageHeaderActions>
      {messages.length === 0 ? (
        // flex-1 is load-bearing: without it this cannot absorb the free space
        // and the composer below ends up mid-page instead of at the bottom.
        <div className="flex flex-1 flex-col items-center justify-center text-muted-foreground">
          {incognito ? (
            <VenetianMask className="h-16 w-16 mb-4 opacity-20" />
          ) : (
            <Zap className="h-16 w-16 mb-4 opacity-20" />
          )}
          <p className="text-lg font-medium">{incognito ? "Incognito" : "Quick Chat"}</p>
          <p className="max-w-sm text-center text-sm">
            {incognito
              ? "Nothing here is saved to your history. Pick a model to start."
              : "Select a provider and model, then start chatting."}
          </p>
        </div>
      ) : (
        <MessageScrollerProvider autoScroll scrollPreviousItemPeek={48}>
          {/* flex-1 + min-h-0: takes the leftover height and may shrink. */}
          <MessageScroller className="min-h-0 flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="gap-0 pe-6 lg:pe-9">
                {messages.map((msg) => {
                  const urlName = msg.provider ? toUrlName(msg.provider) : ""
                  const logo = urlName ? providerLogos[urlName] : null
                  const label = msg.provider ? providerLabels[urlName] ?? msg.provider : ""
                  const isUser = msg.role === "user"
                  return (
                    <MessageScrollerItem
                      key={msg.id}
                      messageId={msg.id}
                      scrollAnchor={isUser}
                      className="py-2"
                    >
                      {/*
                        One Message per transcript row: avatar and content
                        column, reversed for the user so the avatar sits on the
                        right.
                      */}
                      <Message align={isUser ? "end" : "start"}>
                        {/*
                          Avatar at the START of the row, beside the header.

                          The USER gets an Avatar (a container, because the
                          fallback is a glyph). The MODEL gets the logo itself:
                          wrapping it in an Avatar put a ring and a muted disc
                          around a mark that already is the identity, so the
                          logo renders bare at the same 32px slot.

                          `MessageAvatar` defaults to `self-end` (and lifts
                          itself by 2rem when a footer exists), which put the
                          avatar next to the stats line and left the provider
                          name floating on its own. `self-start` wins over the
                          component's `self-end` through `cn`, and the footer
                          lift is cancelled for the same reason.
                        */}
                        {isUser ? (
                          <MessageAvatar className="self-start group-has-data-[slot=message-footer]/message:translate-y-0">
                            {/*
                              The real account, not a generic glyph: the
                              transcript is a record of who said what, and the
                              signed-in user's own initials/avatar is what the
                              sidebar and the profile menu already show.
                            */}
                            <UserAvatar name={me?.name ?? "You"} email={me?.email} />
                          </MessageAvatar>
                        ) : logo ? (
                          <img
                            src={logo}
                            alt={label}
                            className="mt-0.5 size-8 shrink-0 self-start object-contain dark:grayscale dark:brightness-0 dark:invert"
                          />
                        ) : (
                          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center self-start text-xs font-bold text-muted-foreground">
                            AI
                          </span>
                        )}
                        <MessageContent className="gap-1.5">
                          {/*
                            `px-0`: the header labels the content, so it starts
                            where the content starts. The component's default
                            `px-3` indented the provider name 12px right of the
                            answer text, and pulled "You" 12px left of the
                            bubble's right edge - the two "shifted" edges.
                          */}
                          <MessageHeader className="gap-1.5 px-0">
                            <span>{isUser ? (me?.name ?? "You") : label || "AI"}</span>
                            {msg.provider && (
                              <Badge variant="secondary">
                                {modelNames[msg.model ?? ""] ?? msg.model}
                              </Badge>
                            )}
                            {/*
                              No spinner here. It lived at the far right of this header, where it
                              read as a stray glyph beside the answer rather than as state - and it
                              is the wrong place for the fact anyway: a run outlives the tab that
                              started it, so "generating" belongs on the conversation's sidebar row.
                              The live turn already says it in place with the "Thinking…" trace row.
                            */}
                          </MessageHeader>
                          {isUser ? (
                            <>
                              <UserBubble msg={msg} />
                              {/*
                                The user's own turn gets the two controls that make sense on
                                text you wrote: copy it again, and share it. Edit is NOT here
                                yet - the transcript is append-only on the server and the
                                client's user-message ids are generated locally, so an edit
                                could not be saved; see the round notes in FEATURES.md.
                              */}
                              <div className="flex items-center justify-end gap-0.5">
                                <UserMessageActions text={msg.content} />
                              </div>
                            </>
                          ) : (
                            <AssistantTurn
                              msg={msg}
                              /*
                               * `waiting` only for the turn still streaming: a
                               * settled turn with no segments must stay empty
                               * rather than shimmer forever.
                               */
                              waiting={isStreaming && msg.id === messages[messages.length - 1]?.id}
                            />
                          )}
                          {/*
                            Footer: the stats line ABOVE the action buttons, for
                            the assistant turn only. The user's message has no
                            measurements and nothing to copy that is not already
                            in the box they typed it into.

                            Stacked, not inline: the stats are a caption for the
                            turn while the buttons are controls, and a single
                            row of five buttons plus a timestamp put the two on
                            the same footing.

                            Stats are gated on having MEASUREMENTS, not on
                            `provider`: now that provider is set from the first
                            commit, keying it on provider showed a lone
                            timestamp for the whole streaming phase, before any
                            number existed.

                            Kept short — it sits under every reply, so a long
                            sentence repeated down the page is noise. The full
                            detail (exact date, total latency, time to first
                            token) is in the `title`, and permanently in the
                            Request Log's drawer.
                          */}
                          {!isUser && (
                            <MessageFooter
                              className="flex-col items-start gap-1 px-0"
                              title={[
                                new Date(msg.createdAt).toLocaleString(),
                                msg.tokens ? `${msg.tokens} total tokens` : null,
                                msg.latency ? `${msg.latency}ms total` : null,
                                msg.ttftMs ? `${msg.ttftMs}ms to first token` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            >
                              {(msg.tokens || msg.latency) && (
                                <span>
                                  {new Date(msg.createdAt).toLocaleTimeString("en-US", {
                                    hour: "numeric",
                                    minute: "2-digit",
                                  })}
                                  {msg.tokens ? ` · ${msg.tokens} tok` : ""}
                                  {msg.latency ? ` · ${(msg.latency / 1000).toFixed(1)}s` : ""}
                                  {/*
                                    Only rendered when it is a real measurement.
                                    A provider that reports no usage would otherwise
                                    show "0 tok/s", which reads as a fact rather than
                                    a gap.
                                  */}
                                  {msg.tps ? ` · ${msg.tps.toFixed(1)} tok/s` : ""}
                                </span>
                              )}
                              <MessageActions
                                text={(msg.segments ?? [])
                                  .filter((seg): seg is Extract<Segment, { kind: "text" }> => seg.kind === "text")
                                  .map((seg) => seg.text)
                                  .join("\n\n")}
                                disabled={isStreaming}
                                onRegenerate={() => void handleRegenerate(msg)}
                              />
                            </MessageFooter>
                          )}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  )
                })}
                {/*
                  A run whose process went away leaves its words behind and no ending. This row
                  says what happened and offers the one action that helps: continue, with the
                  partial answer already part of the history the next turn is sent with.
                */}
                {cutOff ? (
                  <div className="flex flex-wrap items-center gap-2 px-1 py-3 text-xs text-muted-foreground">
                    <TriangleAlert className="size-3.5 shrink-0 text-amber-500" />
                    <span>
                      {cutOff.status === "interrupted"
                        ? "This answer was cut off when the gateway restarted."
                        : "This answer stopped before it finished."}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isStreaming}
                      onClick={() => void continueAnswer()}
                    >
                      Continue
                    </Button>
                  </div>
                ) : null}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                {/*
                  Inside the provider: the rail reads the scroller's context.
                  After the viewport so it paints above the transcript, before
                  the scroll-to-bottom button so the two never overlap.
                */}
                <MessageJumpRail messages={messages} />
                <MessageScrollerButton className="rounded-full" />
              </MessageScroller>
            </MessageScrollerProvider>
          )}

          {/* Composer.
              A normal flex child, NOT `absolute bottom-0`. Absolute pinning only
              looked correct while the content was short: as the message list grew
              the page scrolled and carried the composer with it. As a sibling it
              stays put because the scroller above absorbs the overflow. */}
          {/*
            `@container/composer` makes the form its own query host.

            The composer's breakpoints must follow the width of the CHAT COLUMN,
            not the viewport: the same 900px window leaves the column ~440px with
            the history panel open and ~680px with it closed, so a viewport
            breakpoint would size the controls for a width they do not have. The
            container sits on the form (not the column) so the message list keeps
            its own layout untouched.
          */}
          <form onSubmit={handleSubmit} className="@container/composer relative shrink-0 pt-3">
            {/*
              Staged files, as `Attachment` cards above the input.

              The ai-elements Prompt Input is built from InputGroup plus
              Attachment, so a staged file is the component's own card: media,
              title, size and a remove action, all in the registry's shape. Shown
              as a row rather than inside the field so the filename and size stay
              readable and each file can be removed without touching the text.
            */}
            {pendingFiles.length > 0 && (
              <AttachmentGroup className="mb-2">
                {pendingFiles.map((f) => (
                  <Attachment key={f.id} size="xs" className="w-fit" title={`${f.name} · ${formatBytes(f.size)}`}>
                    <AttachmentMedia>
                      <Paperclip className="size-3.5" />
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle>{f.name}</AttachmentTitle>
                      <AttachmentDescription>{formatBytes(f.size)}</AttachmentDescription>
                    </AttachmentContent>
                    <AttachmentActions>
                      <AttachmentAction
                        onClick={() => setPendingFiles((prev) => prev.filter((p) => p.id !== f.id))}
                        aria-label={`Remove ${f.name}`}
                      >
                        <X className="size-3" />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Attachment>
                ))}
              </AttachmentGroup>
            )}
            {/*
              Slash commands, only while the composer starts with "/".

              They used to be a group inside the "+" menu, which meant a command
              you were halfway through typing was nowhere near the text. Anchored
              to the form's own width (`inset-x-0`), the popup grows and shrinks
              with the composer instead of being a fixed-width menu.
            */}
            {input.startsWith("/") && (
              <div className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg">
                {SLASH_COMMANDS.filter((cmd) =>
                  cmd.name.startsWith(input.slice(1).split(" ")[0].toLowerCase()),
                ).map((cmd) => (
                  <button
                    key={cmd.name}
                    type="button"
                    onClick={() => {
                      setInput(`/${cmd.name} `)
                      document.getElementById("chat-input")?.focus()
                    }}
                    className="flex w-full items-baseline gap-2 px-3 py-2 text-start transition-colors hover:bg-accent/60"
                  >
                    <code className="font-mono text-xs text-muted-foreground">/{cmd.name}</code>
                    <span className="text-xs">{cmd.description}</span>
                  </button>
                ))}
              </div>
            )}
            <InputGroup className="has-disabled:opacity-100 has-disabled:bg-transparent dark:has-disabled:bg-input/30">
              <InputGroupTextarea
                id="chat-input"
                className="p-3"
                maxLength={4000}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder={
                  !provider || !model
                    ? "Select provider and model, or type /help"
                    : "Type a message, or / for commands"
                }
                /*
                 * Only disabled while STREAMING — not for a missing provider.
                 *
                 * Commands like `/help` and `/history` need no model, and they are
                 * exactly the commands you want when the composer is otherwise
                 * unusable. Blocking them on "no provider selected" made the help
                 * command unreachable at the one moment it is most needed. Sending
                 * an actual message without a provider is still refused, in
                 * `handleSubmit`.
                 */
                disabled={isStreaming}
              />
              <InputGroupAddon align="block-end">
                {/*
                  The docs' Prompt Input addon, literally: attach on the left,
                  send on the right, nothing else inside the field. The gateway's
                  own controls (provider, model, tools) moved into the "+" menu
                  below, which is the third component the Prompt Input is
                  composed from (InputGroup + Attachment + DropdownMenu).
                */}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".pdf,.docx,.txt,.md,.json,.csv,.html,.htm,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*,text/*"
                  className="hidden"
                  onChange={async (e) => {
                    const picked = Array.from(e.target.files ?? [])
                    // Reset immediately so re-picking the same file re-fires change.
                    e.target.value = ""
                    if (picked.length === 0) return

                    const added: PendingFile[] = []
                    for (const file of picked) {
                      if (file.size > MAX_FILE_BYTES) {
                        toast.error(`"${file.name}" is ${formatBytes(file.size)}; the limit is 20 MB.`)
                        continue
                      }
                      try {
                        added.push({
                          id: `file-${Date.now()}-${file.name}`,
                          name: file.name,
                          size: file.size,
                          data: await readAsBase64(file),
                        })
                      } catch (err: any) {
                        toast.error(err?.message ?? `Could not read "${file.name}".`)
                      }
                    }
                    if (added.length) setPendingFiles((prev) => [...prev, ...added])
                  }}
                />
                {/*
                  The "+" control: attach tiles and saved prompts, in a popover
                  on a desktop and a drawer on a phone.
                */}
                <PlusMenu
                  onPickGallery={() => pickFile("image/*")}
                  onPickCamera={() => pickFile("image/*", "environment")}
                  onPickFile={() => pickFile("")}
                  prompts={prompts ?? []}
                  onInsertPrompt={(body) => setInput((prev) => (prev ? `${prev}\n\n${body}` : body))}
                  onSavePrompt={() => {
                    const body = input.trim()
                    if (!body) {
                      toast.error("Type the prompt in the composer first, then save it.")
                      return
                    }
                    const title = body.length > 40 ? `${body.slice(0, 40)}…` : body
                    createPrompt.mutate({ title, body })
                  }}
                />

                {/*
                  Tools, as their own control beside the "+": a menu on a
                  desktop, a drawer on a phone.
                */}
                <ToolsMenu
                  useMcp={useMcp}
                  setUseMcp={setUseMcp}
                  useSearch={useSearch}
                  setUseSearch={setUseSearch}
                  usePython={usePython}
                  setUsePython={setUsePython}
                />

                {/*
                  The model picker, its own control beside the "+": a popover on
                  a desktop, a drawer on a phone.
                */}
                <ModelMenu
                  provider={provider}
                  setProvider={setProvider}
                  model={model}
                  setModel={setModel}
                  models={models}
                  aliases={picker?.aliases ?? []}
                  modelNames={modelNames}
                  modelLimits={modelLimits}
                  modelThinking={modelThinking}
                  modelModalities={modelModalities}
                  activeAccounts={activeAccounts}
                  thinking={thinking}
                  setThinking={setThinking}
                  loading={modelsLoading}
                  onPrefetch={prefetchModels}
                />

                {/*
                  Context usage: the ring is the trigger, the panel behind it
                  carries the breakdown.
                */}
                <ContextMenu
                  usedTokens={usedTokens}
                  contextLimit={contextLimit}
                  contextRatio={contextRatio}
                  contextTone={contextTone}
                  inputTokens={inputTokens}
                  outputTokens={outputTokens}
                  cacheReadTokens={cacheReadTokens}
                  tools={[
                    ...(useSearch ? ["web_search"] : []),
                    ...(usePython ? ["python"] : []),
                  ]}
                  mcp={useMcp}
                />

                {/*
                  The send control: circular default button, arrow-up glyph.
                */}
                <InputGroupButton
                  type="submit"
                  size="icon-sm"
                  variant="default"
                  className="rounded-full"
                  aria-label="Send"
                  /*
                   * Enabled for a slash command with no provider chosen, since
                   * commands are handled locally and never reach a model. A plain
                   * message still requires a provider — `handleSubmit` enforces it.
                   */
                  disabled={
                    isStreaming ||
                    (!parseSlash(input) &&
                      (!input.trim() && pendingFiles.length === 0 ? true : !provider || !model))
                  }
                >
                  <ArrowUp />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>



        {/* ─── /help overlay ─────────────────────────────────────── */}
        <Dialog open={showHelp} onOpenChange={setShowHelp}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Commands</DialogTitle>
              <DialogDescription>
                Type these into the composer. They run locally. They are controls, not messages
                sent to the model.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1">
              {SLASH_COMMANDS.map((cmd) => (
                <div key={cmd.name} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">/{cmd.name}</code>
                  <span className="text-muted-foreground">{cmd.description}</span>
                </div>
              ))}
            </div>

            {/*
              The roadmap, plainly labelled as not-yet-working.

              `opacity-60` and a heading that says "coming soon" rather than
              showing these as disabled menu items: inside a list of real
              commands, a greyed entry still reads as a broken command.
            */}
            <div className="mt-4 border-t pt-4">
              <div className="mb-2 text-xs font-medium text-muted-foreground">Coming soon</div>
              <div className="space-y-1.5">
                {COMING_SOON.map((item) => (
                  <div key={item.title} className="flex items-baseline gap-2 text-xs opacity-60">
                    <span className="font-medium">{item.title}</span>
                    <span className="text-muted-foreground">{item.description}</span>
                  </div>
                ))}
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* ─── per-conversation settings ─────────────────────────── */}
        <ConversationSettings
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          conversationId={conversationId}
          conversation={conversation ?? null}
        />
    </div>
  )
}

