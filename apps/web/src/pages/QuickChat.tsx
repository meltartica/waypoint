import { useState, useRef, useEffect } from "react"
import { useAccounts } from "@/hooks/useApi"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollArea } from "@/components/ui/scroll-area"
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
  role: "user" | "assistant"
  content: string
  provider?: string
  model?: string
  tokens?: number
  latency?: number
}

export default function QuickChat() {
  const { data: accounts, isLoading } = useAccounts()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [models, setModels] = useState<string[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)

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

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || !provider || !model || isStreaming) return

    const userMessage: Message = { role: "user", content: input.trim() }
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
            role: "assistant",
            content: data.choices[0].message.content,
            provider: data.provider,
            model: data.model,
            tokens: data.usage?.total_tokens,
            latency: data.latencyMs,
          },
        ])
      } else {
        const errMsg = data.error?.message ?? "No response"
        setMessages((prev) => [...prev, { role: "assistant", content: `Error: ${errMsg}` }])
        toast.error(errMsg)
      }
    } catch (err: any) {
      const errMsg = err.response?.data?.error?.message ?? err.message
      setMessages((prev) => [...prev, { role: "assistant", content: `Error: ${errMsg}` }])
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
      <div className="flex items-center gap-4 mb-4">
        <h2 className="text-2xl font-bold">Quick Chat</h2>
        <Select value={provider} onValueChange={(v) => { setProvider(v); setModel(""); }}>
          <SelectTrigger className="w-48">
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
          <SelectTrigger className="w-56">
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
            <ScrollArea className="flex-1">
              <div className="p-4 space-y-4">
                {messages.map((msg, i) => {
                const urlName = msg.provider ? toUrlName(msg.provider) : ""
                const logo = urlName ? providerLogos[urlName] : null
                const label = msg.provider ? providerLabels[urlName] ?? msg.provider : ""
                return (
                  <div
                    key={i}
                    className={`flex gap-3 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                  >
                    {msg.role === "assistant" && (
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted">
                        {logo ? (
                          <img src={logo} alt="" className="h-5 w-5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
                        ) : (
                          <span className="text-xs font-bold">AI</span>
                        )}
                      </div>
                    )}
                    <div
                      className={`max-w-[70%] rounded-lg px-4 py-2 ${
                        msg.role === "user"
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted"
                      }`}
                    >
                      <p className="text-sm whitespace-pre-wrap">{msg.content}</p>
                      {msg.provider && (
                        <p className="text-xs mt-1 opacity-70">
                          {label} · {msg.model} · {msg.tokens} tokens · {msg.latency}ms
                        </p>
                      )}
                    </div>
                    {msg.role === "user" && (
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted">
                        <User className="h-4 w-4" />
                      </div>
                    )}
                  </div>
                )
              })}
              {isStreaming && (
                <div className="flex gap-3">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted">
                    {provider && providerLogos[toUrlName(provider)] ? (
                      <img src={providerLogos[toUrlName(provider)]} alt="" className="h-5 w-5 object-contain dark:grayscale dark:brightness-0 dark:invert" />
                    ) : (
                      <span className="text-xs font-bold">AI</span>
                    )}
                  </div>
                  <div className="bg-muted rounded-lg px-4 py-2">
                    <div className="flex gap-1">
                      <div className="h-2 w-2 rounded-full bg-muted-foreground animate-bounce" />
                      <div className="h-2 w-2 rounded-full bg-muted-foreground animate-bounce [animation-delay:0.2s]" />
                      <div className="h-2 w-2 rounded-full bg-muted-foreground animate-bounce [animation-delay:0.4s]" />
                    </div>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
              </div>
            </ScrollArea>
          )}

          {/* Input */}
          <form onSubmit={handleSubmit} className="border-t p-4">
            <div className="flex gap-2">
              <Input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Type a message..."
                disabled={isStreaming || !provider || !model}
                className="flex-1"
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
