import { useState, useEffect } from "react"
import { useAccounts } from "@/hooks/useApi"
import { Card, CardContent } from "@/components/ui/card"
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Send, User, Zap } from "lucide-react"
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

const THINKING_STEPS = ["Thinking…", "Reasoning…", "Generating…"]

const PREVIEW_LENGTH = 180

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

function ThinkingStatus() {
  const [step, setStep] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setStep((s) => (s + 1) % THINKING_STEPS.length), 1600)
    return () => clearInterval(timer)
  }, [])
  return (
    <span className="text-sm text-muted-foreground tabular-nums">
      {THINKING_STEPS[step]}
    </span>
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
    setMessages((prev) => [...prev, userMessage])
    setInput("")
    setIsStreaming(true)

    try {
      const res = await api.post("/v1/chat/completions", {
        model,
        messages: [...messages, userMessage].map((m) => ({
          role: m.role,
          content: m.content,
        })),
      })

      const data = res.data

      if (data.choices?.[0]?.message?.content) {
        setMessages((prev) => [
          ...prev,
          {
            id: newId(),
            role: "assistant",
            content: data.choices[0].message.content,
            createdAt: Date.now(),
            provider: data.waypoint?.provider ?? data.provider,
            model: data.model,
            tokens: data.usage?.total_tokens,
            latency: data.waypoint?.latency_ms ?? data.latencyMs,
          },
        ])
      } else {
        const errMsg = data.error?.message ?? "No response"
        setMessages((prev) => [...prev, { id: newId(), role: "assistant", content: `Error: ${errMsg}`, createdAt: Date.now() }])
        toast.error(errMsg)
      }
    } catch (err: any) {
      const errMsg = err.response?.data?.error?.message ?? err.message
      setMessages((prev) => [...prev, { id: newId(), role: "assistant", content: `Error: ${errMsg}`, createdAt: Date.now() }])
      toast.error(errMsg)
    } finally {
      setIsStreaming(false)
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
    <div className="flex flex-col h-[calc(100vh-8rem)]">
      {/* Header */}
      <div className="flex flex-col gap-3 mb-4 sm:flex-row sm:items-center sm:gap-4">
        <h2 className="text-2xl font-bold">Quick Chat</h2>
        <div className="flex flex-wrap items-center gap-2 sm:gap-4 sm:ml-auto">
          <Select value={provider} onValueChange={(v) => { setProvider(v); setModel(""); }}>
            <SelectTrigger className="w-full sm:w-48">
              <SelectValue placeholder="Provider" />
            </SelectTrigger>
            <SelectContent>
              {activeAccounts.map((account: any) => {
                const urlName = toUrlName(account.provider)
                const logo = providerLogos[urlName]
                return (
                  <SelectItem key={account.provider} value={account.provider}>
                    <span className="flex items-center gap-2">
                      {logo && <img src={logo} alt="" className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert" />}
                      {providerLabels[urlName] ?? account.provider}
                    </span>
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
          <Select value={model} onValueChange={setModel} disabled={!provider || models.length === 0}>
            <SelectTrigger className="w-full sm:w-56">
              <SelectValue placeholder={models.length === 0 ? "No models" : "Model"} />
            </SelectTrigger>
            <SelectContent>
              {models.map((m) => (
                <SelectItem key={m} value={m}>
                  {m}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Messages */}
      <Card className="flex-1 overflow-hidden">
        <CardContent className="p-0 h-full flex flex-col">
          {messages.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground p-4">
              <Zap className="h-16 w-16 mb-4 opacity-20" />
              <p className="text-lg font-medium">Quick Chat</p>
              <p className="text-sm">Select a provider and model, then start chatting.</p>
            </div>
          ) : (
            <MessageScrollerProvider autoScroll scrollPreviousItemPeek={48}>
              <MessageScroller className="flex-1">
                <MessageScrollerViewport>
                  <MessageScrollerContent className="gap-0 p-4">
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
                            <div className="flex w-full flex-col gap-1 max-w-[80%]">
                              <div className={`flex items-center gap-1.5 text-xs font-medium text-muted-foreground ${msg.role === "user" ? "self-end" : ""}`}>
                                <span>{msg.role === "user" ? "You" : (label || "AI")}</span>
                                {msg.provider && <Badge variant="secondary">{msg.model}</Badge>}
                              </div>
                              <Bubble
                                variant={msg.role === "user" ? "default" : "muted"}
                                align={msg.role === "user" ? "end" : "start"}
                                className="max-w-[40rem]"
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
                    {isStreaming && (() => {
                      const urlName = provider ? toUrlName(provider) : ""
                      const logo = urlName ? providerLogos[urlName] : null
                      const label = provider ? providerLabels[urlName] ?? provider : "AI"
                      return (
                        <MessageScrollerItem className="py-2">
                          <div className="flex gap-3">
                            <div className="relative shrink-0 self-start">
                              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted overflow-hidden">
                                {logo ? (
                                  <img src={logo} alt="" className="h-5 w-5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
                                ) : (
                                  <span className="text-xs font-bold">AI</span>
                                )}
                              </div>
                              <span className="absolute -inset-1 rounded-xl border-2 border-primary/40 animate-ping" />
                            </div>
                            <div className="flex flex-col gap-1.5 justify-center">
                              <span className="text-xs font-medium text-muted-foreground">{label}</span>
                              <div className="flex items-center gap-2">
                                <span className="relative flex h-2 w-2">
                                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-60" />
                                  <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
                                </span>
                                <ThinkingStatus />
                              </div>
                            </div>
                          </div>
                        </MessageScrollerItem>
                      )
                    })()}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton className="rounded-full" />
              </MessageScroller>
            </MessageScrollerProvider>
          )}

          {/* Input */}
          <form onSubmit={handleSubmit} className="border-t p-4">
            <div className="flex gap-2">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder="Type a message..."
                disabled={isStreaming || !provider || !model}
                rows={1}
                className="flex-1 min-h-9 max-h-48 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-sm transition-[color,box-shadow] placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm [field-sizing:content]"
              />
              <Button type="submit" disabled={isStreaming || !input.trim() || !provider || !model}>
                <Send className="h-4 w-4" />
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
