import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import api from "@/lib/api"

interface Replayable {
  replayable: boolean
  reason?: string
  model?: string
  strippedParts?: number
}

interface ReplayResult {
  content: string
  model: string
  provider: string
  finishReason: string
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
  latencyMs: number
  note?: string
}

/**
 * Replay a logged request.
 *
 * The log stopped being only a record: a failed call can be retried, and a cheap
 * model's answer compared with an expensive one's, without the caller having kept the
 * prompt. Two things the UI has to be honest about, because both make a replay differ
 * from the original:
 *
 *  - **The model may be changed**, which is the feature, and the answer may therefore
 *    legitimately differ.
 *  - **A replay is a NEW request**: it costs money now and is attributed to whoever
 *    clicks the button, not to the key that made the original call.
 */
export function ReplayCard({ requestId, originalModel }: { requestId: string; originalModel: string }) {
  const [model, setModel] = useState("")
  const [result, setResult] = useState<ReplayResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const { data: availability } = useQuery({
    queryKey: ["replayable", requestId],
    queryFn: () => api.get(`/requests/${requestId}/replayable`).then((r) => r.data.data as Replayable),
  })

  const replay = useMutation({
    mutationFn: () =>
      api
        .post(`/requests/${requestId}/replay`, model.trim() ? { model: model.trim() } : {})
        .then((r) => r.data.data as ReplayResult),
    onSuccess: (data) => {
      setResult(data)
      setError(null)
    },
    onError: (err: any) => {
      setError(err.response?.data?.error?.message ?? err.message ?? "The replay failed.")
      setResult(null)
    },
  })

  if (availability && !availability.replayable) {
    return (
      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Replay</h4>
        <p className="text-xs text-muted-foreground">{availability.reason}</p>
      </section>
    )
  }

  return (
    <section className="space-y-3">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Replay</h4>
      <p className="text-xs text-muted-foreground">
        Re-sends the stored prompt through the gateway as a new request: it costs money now and is
        logged against you, not against the key that made the original call.
      </p>
      <div className="space-y-2">
        <Label htmlFor={`replay-model-${requestId}`} className="text-xs">
          Model (leave empty for {originalModel})
        </Label>
        <Input
          id={`replay-model-${requestId}`}
          value={model}
          placeholder={originalModel}
          onChange={(e) => setModel(e.target.value)}
        />
      </div>
      <Button size="sm" variant="outline" onClick={() => replay.mutate()} disabled={replay.isPending}>
        <RefreshCw size={14} className="mr-1" />
        {replay.isPending ? "Replaying..." : "Replay"}
      </Button>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      {result ? (
        <div className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium">{result.provider}</span>
            <span className="font-mono">{result.model}</span>
            <span className="text-muted-foreground">{result.finishReason}</span>
            <span className="text-muted-foreground tabular-nums">
              {result.usage.inputTokens} in, {result.usage.outputTokens} out, {result.latencyMs}ms
            </span>
          </div>
          <p className="whitespace-pre-wrap text-xs">{result.content || "(no text in the answer)"}</p>
          {result.note ? <p className="text-xs text-muted-foreground">{result.note}</p> : null}
        </div>
      ) : null}
    </section>
  )
}
