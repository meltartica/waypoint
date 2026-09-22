import { useState, useEffect } from "react"
import { useAccounts } from "@/hooks/useApi"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Badge } from "@/components/ui/badge"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Collapsible, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ChevronDown } from "lucide-react"
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from "@/components/ui/message-scroller"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from "@/components/ui/combobox"
import { Send, User, Zap, Wrench, Check as CheckIcon } from "lucide-react"
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker"
import { Spinner } from "@/components/ui/spinner"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { providerLabels, providerLogos, toUrlName } from "./Providers"
import api from "@/lib/api"
import { toast } from "sonner"

interface Message {
  id: string
  role: "user" | "assistant"
  content: string
  createdAt: number
  provider?: string
  model?: string
  tokens?: number
  latency?: number
}

let nextId = 0
const newId = () => `msg-${++nextId}`

const PREVIEW_LENGTH = 180

/** A live event shown while the response streams, rendered as a Marker. */
interface LiveEvent {
  kind: "status" | "tool" | "complete"
  text: string
  toolName?: string
}

function MessageBubbleContent({ msg }: { msg: Message }) {
  const [open, setOpen] = useState(false)
  const isLong = msg.content.length > PREVIEW_LENGTH

  return (
    <BubbleContent className="whitespace-pre-line">
      <Collapsible open={open} onOpenChange={setOpen}>
        {open || !isLong ? (
          <div>{msg.content}</div>
        ) : (
          <div className="line-clamp-5">{msg.content}</div>
        )}
        {isLong ? (
          <CollapsibleTrigger asChild>
            <Button
              variant="link"
              className="gap-1 p-0 h-auto text-muted-foreground"
            >
              {open ? "Show less" : "Show more"}
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-180" : ""}`}
              />
            </Button>
          </CollapsibleTrigger>
        ) : null}
      </Collapsible>
    </BubbleContent>
  )
}

/**
 * Markers are presentational by default, so the role follows intent: a live
 * update gets role="status" so assistive tech announces it, and a labelled
 * divider deliberately gets no separator role (its text would not be announced).
 */
function LiveEventMarker({ event, showSpinner }: { event: LiveEvent; showSpinner: boolean }) {
  if (event.kind === "tool") {
    return (
      <Marker>
        <MarkerIcon>
          <Wrench className="size-4" />
        </MarkerIcon>
        <MarkerContent>Called {event.toolName ?? "tool"}</MarkerContent>
      </Marker>
    )
  }

  if (event.kind === "complete") {
    return (
      <Marker variant="border">
        <MarkerIcon>
          <CheckIcon className="size-4" />
        </MarkerIcon>
        <MarkerContent>{event.text}</MarkerContent>
      </Marker>
    )
  }

  return (
    <Marker role="status">
      <MarkerIcon>{showSpinner ? <Spinner /> : <Zap className="size-4" />}</MarkerIcon>
      <MarkerContent className="shimmer">{event.text}</MarkerContent>
    </Marker>
  )
}

export default function QuickChat() {
  const { data: accounts, isLoading } = useAccounts()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [models, setModels] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [liveEvent, setLiveEvent] = useState<LiveEvent | null>(null)
  const providerAnchor = useComboboxAnchor()

  const activeAccounts = (accounts ?? []).filter((a: any) => a.active)

  useEffect(() => {
    if (!provider) {
      setModels([])
      return
    }
    const loadModels = async () => {
      try {
        const res = await api.get(`/providers/${provider}/models`)
        if (res.data.success) {
          setModels(res.data.data ?? [])
        }
      } catch {
        setModels([])
      }
    }
    loadModels()
  }, [provider])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || !provider || !model || isStreaming) return

    const userMessage: Message = { id: newId(), role: "user", content: input.trim(), createdAt: Date.now() }
    const history = [...messages, userMessage]
    setMessages(history)
    setInput("")
    setIsStreaming(true)
    setLiveEvent({ kind: "status", text: "Thinking…" })

    // The assistant bubble is created empty and filled in as deltas arrive, so
    // the text visibly grows instead of appearing all at once.
    const assistantId = newId()
    let assistantText = ""
    let started = Date.now()

    const upsertAssistant = (patch: Partial<Message>) => {
      setMessages((prev) => {
        const existing = prev.find((m) => m.id === assistantId)
        if (existing) {
          return prev.map((m) => (m.id === assistantId ? { ...m, ...patch } : m))
        }
        return [
          ...prev,
          {
            id: assistantId,
            role: "assistant",
            content: "",
            createdAt: Date.now(),
            ...patch,
          },
        ]
      })
    }

    try {
      const token = localStorage.getItem("persist:waypoint-auth")
      const parsed = token ? JSON.parse(token) : null
      const jwt = parsed?.accessToken ? JSON.parse(parsed.accessToken) : null

      // Stream via the API's SSE endpoint rather than buffering the whole answer.
      const base = import.meta.env.VITE_API_URL ?? ""
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages: history.map((m) => ({ role: m.role, content: m.content })),
        }),
      })

      if (!res.ok || !res.body) {
        throw new Error(`Request failed (${res.status})`)
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      // Tool-call arguments arrive as fragments keyed by index.
      const toolFragments = new Map<number, { name: string; args: string }>()
      let usage: any = null
      let providerName: string | undefined

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let idx: number
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const line = frame.split("\n").find((l) => l.startsWith("data: "))
          if (!line) continue
          const payload = line.slice(6)
          if (payload === "[DONE]") continue

          let parsedFrame: any
          try {
            parsedFrame = JSON.parse(payload)
          } catch {
            continue
          }

          if (parsedFrame.error) throw new Error(parsedFrame.error.message ?? "Stream error")
          if (parsedFrame.usage) usage = parsedFrame.usage

          const delta = parsedFrame.choices?.[0]?.delta
          if (!delta) continue

          if (typeof delta.content === "string" && delta.content) {
            assistantText += delta.content
            upsertAssistant({ content: assistantText })
            setLiveEvent({ kind: "status", text: "Generating…" })
          }

          for (const call of delta.tool_calls ?? []) {
            const key = call.index ?? 0
            const cur = toolFragments.get(key) ?? { name: "", args: "" }
            if (call.function?.name) cur.name = call.function.name
            if (call.function?.arguments) cur.args += call.function.arguments
            toolFragments.set(key, cur)
            setLiveEvent({ kind: "tool", text: cur.name, toolName: cur.name })
          }
        }
      }

      const elapsed = Date.now() - started
      upsertAssistant({
        content: assistantText,
        model,
        provider,
        tokens: usage?.total_tokens,
        latency: elapsed,
      })
      providerName = provider

      // Replace the live marker with a settled summary row.
      setLiveEvent({
        kind: "complete",
        text: `${providerName ?? "model"} · ${usage?.total_tokens ?? "?"} tokens · ${elapsed}ms`,
      })

      if (!assistantText) {
        upsertAssistant({ content: "(empty response)" })
      }
    } catch (err: any) {
      const errMsg = err?.message ?? "Request failed"
      upsertAssistant({ content: `Error: ${errMsg}` })
      toast.error(errMsg)
      setLiveEvent(null)
    } finally {
      setIsStreaming(false)
      // Clear the settled marker shortly after so it does not linger forever.
      setTimeout(() => setLiveEvent(null), 4000)
    }
  }

  if (isLoading) {
    return (
    <div className="flex flex-col h-[calc(100vh-8rem)]">
        <Skeleton className="h-10 w-full mb-4" />
        <Skeleton className="flex-1 w-full" />
      </div>
    )
  }

  return (
    <div className="relative flex flex-col flex-1 min-h-0">
      {messages.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground pb-36">
          <Zap className="h-16 w-16 mb-4 opacity-20" />
          <p className="text-lg font-medium">Quick Chat</p>
          <p className="text-sm">Select a provider and model, then start chatting.</p>
        </div>
      ) : (
            <MessageScrollerProvider autoScroll scrollPreviousItemPeek={48}>
              <MessageScroller className="flex-1 pb-32">
                <MessageScrollerViewport>
                  <MessageScrollerContent className="gap-0">
                    {messages.map((msg) => {
                      const urlName = msg.provider ? toUrlName(msg.provider) : ""
                      const logo = urlName ? providerLogos[urlName] : null
                      const label = msg.provider ? providerLabels[urlName] ?? msg.provider : ""
                      return (
                        <MessageScrollerItem
                          key={msg.id}
                          messageId={msg.id}
                          scrollAnchor={msg.role === "user"}
                          className="py-2"
                        >
                          <div className={`flex gap-3 ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
                            {msg.role === "assistant" && (
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted overflow-hidden self-start">
                                {logo ? (
                                  <img src={logo} alt={label} className="h-5 w-5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
                                ) : (
                                  <span className="text-xs font-bold">AI</span>
                                )}
                              </div>
                            )}
                            <div className="flex w-full flex-col gap-1">
                              <div className={`flex items-center gap-1.5 text-xs font-medium text-muted-foreground ${msg.role === "user" ? "self-end" : ""}`}>
                                <span>{msg.role === "user" ? "You" : (label || "AI")}</span>
                                {msg.provider && <Badge variant="secondary">{msg.model}</Badge>}
                              </div>
                              <Bubble
                                variant={msg.role === "user" ? "default" : "muted"}
                                align={msg.role === "user" ? "end" : "start"}
                              >
                                <MessageBubbleContent msg={msg} />
                              </Bubble>
                              {msg.provider && (
                                <div
                                  className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground ${msg.role === "user" ? "self-end" : ""}`}
                                >
                                  <span>{new Date(msg.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })} · {msg.tokens} tokens · {msg.latency}ms</span>
                                </div>
                              )}
                            </div>
                            {msg.role === "user" && (
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted self-start">
                                <User className="h-4 w-4" />
                              </div>
                            )}
                          </div>
                        </MessageScrollerItem>
                      )
                    })}
                    {liveEvent && (
                      <MessageScrollerItem className="py-2">
                        <div className="ps-11">
                          <LiveEventMarker event={liveEvent} showSpinner={isStreaming} />
                        </div>
                      </MessageScrollerItem>
                    )}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton className="rounded-full" />
              </MessageScroller>
            </MessageScrollerProvider>
          )}

          {/* Input */}
          <form
            onSubmit={handleSubmit}
            className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background via-background/95 to-transparent pt-8"
          >
            <InputGroup className="has-disabled:opacity-100 has-disabled:bg-transparent dark:has-disabled:bg-input/30">
              <InputGroupTextarea
                id="chat-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder={!provider || !model ? "Select provider and model" : "Type a message..."}
                disabled={isStreaming || !provider || !model}
              />
              <InputGroupAddon align="block-end" className="justify-end">
                <InputGroupText>{input.length}/4000</InputGroupText>
                <div ref={providerAnchor}>
                  <Combobox
                    items={activeAccounts.map((account: any) => account.provider)}
                    value={provider}
                    onValueChange={(v) => { setProvider(v ?? ""); setModel(""); }}
                    itemToStringLabel={(id) => providerLabels[toUrlName(String(id))] ?? String(id)}
                    autoHighlight
                  >
                    <ComboboxInput placeholder="Provider" className="w-40">
                      {provider && (() => {
                        const urlName = toUrlName(provider)
                        const logo = providerLogos[urlName]
                        if (!logo) return null
                        return (
                          <InputGroupAddon>
                            <img
                              src={logo}
                              alt=""
                              className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
                            />
                          </InputGroupAddon>
                        )
                      })()}
                    </ComboboxInput>
                    <ComboboxContent className="w-40" anchor={providerAnchor.current}>
                      <ComboboxEmpty>No providers found.</ComboboxEmpty>
                      <ComboboxList>
                        {(item: any) => {
                          const urlName = toUrlName(item)
                          return (
                            <ComboboxItem key={item} value={item}>
                              {providerLogos[urlName] && (
                                <img
                                  src={providerLogos[urlName]}
                                  alt=""
                                  className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
                                />
                              )}
                              {providerLabels[urlName] ?? item}
                            </ComboboxItem>
                          )
                        }}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                </div>
                <Combobox
                  items={models}
                  value={model}
                  onValueChange={(v) => setModel(v ?? "")}
                  disabled={!provider || models.length === 0}
                  autoHighlight
                >
                  <ComboboxInput placeholder={models.length === 0 ? "No models" : "Model"} className="w-40" />
                  <ComboboxContent className="w-40">
                    <ComboboxEmpty>No models found.</ComboboxEmpty>
                    <ComboboxList>
                      {(item: any) => (
                        <ComboboxItem key={item} value={item}>
                          {item}
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                <InputGroupButton
                  type="submit"
                  variant="default"
                  size="sm"
                  disabled={isStreaming || !input.trim() || !provider || !model}
                >
                  <Send className="h-4 w-4" />
                  Send
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>
      </div>
  )
}
