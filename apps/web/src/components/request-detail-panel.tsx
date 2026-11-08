import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { ScrollArea } from "@/components/ui/scroll-area"
import { JsonActions } from "@/components/json-actions"
import { ReplayCard } from "@/components/replay-card"
import { providerLabels, toUrlName } from "@/pages/Providers"

/**
 * The fields available for one request.
 *
 * Deliberately mirrors what the gateway actually stores. Fields this upstream does
 * not report (reasoning-token split, request/response headers, client location)
 * are absent rather than guessed — see the "Not recorded" section, which names
 * them so their absence is explicit. Anything the gateway DOES record must be
 * listed here and rendered, or the section becomes a lie.
 */
export interface RequestDetail {
  id: string
  provider: string
  model: string
  name?: string | null
  status: string
  statusCode?: number | null
  error?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cost: number
  unpriced?: boolean
  latencyMs: number
  ttftMs?: number | null
  tokensPerSecond?: number | null
  /** Which gateway key made the call. Null for a dashboard JWT. */
  gatewayKeyPrefix?: string | null
  /** Caller address, and their `User-Agent`. */
  clientIp?: string | null
  userAgent?: string | null
  timestamp: string
}

function formatNumber(n: number | undefined | null): string {
  if (n == null) return "-"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${ms} ms`
}

function Row({
  label,
  value,
  mono,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className={`text-right break-words ${mono ? "font-mono text-xs" : ""}`}>
        {value ?? "-"}
      </span>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="px-5 py-4">
      <h4 className="mb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h4>
      <div className="divide-y divide-border/60">{children}</div>
    </section>
  )
}

/** The JSON handed to Copy/Download — the panel's own data plus identity fields. */
export function requestToJson(req: RequestDetail) {
  return {
    id: req.id,
    timestamp: req.timestamp,
    statusCode: req.statusCode ?? null,
    status: req.status,
    endpoint: "/v1/chat/completions",
    method: "POST",
    streaming: req.ttftMs != null,
    protocol: "openai-chat",
    provider: req.provider,
    model: { requested: req.model, name: req.name ?? null },
    latencyMs: req.latencyMs,
    ttftMs: req.ttftMs ?? null,
    tokensPerSecond: req.tokensPerSecond ?? null,
    tokens: {
      input: req.inputTokens,
      output: req.outputTokens,
      cacheRead: req.cacheReadTokens ?? 0,
      cacheWrite: req.cacheWriteTokens ?? 0,
    },
    cost: { total: req.cost, currency: "USD", unpriced: req.unpriced ?? false },
    error: req.error ?? null,
    caller: {
      gatewayKeyPrefix: req.gatewayKeyPrefix ?? null,
      clientIp: req.clientIp ?? null,
      userAgent: req.userAgent ?? null,
    },
  }
}

export function RequestDetailPanel({ req }: { req: RequestDetail }) {
  const modelLabel = req.name ?? req.model
  const statusOk = (req.statusCode ?? 0) < 400

  return (
    <ScrollArea className="h-full" data-slot="request-detail">
      {/* Header: status + model + when */}
      <div className="border-b px-5 py-4">
        <div className="flex items-center gap-2">
          <Badge variant={statusOk ? "default" : "destructive"} className="tabular-nums">
            {req.statusCode ?? req.status}
          </Badge>
          <span className="font-medium">{modelLabel}</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {new Date(req.timestamp).toLocaleString()} · {formatDuration(req.latencyMs)}
        </p>
        <JsonActions
          data={requestToJson(req)}
          filename={`request-${req.id}`}
          className="mt-3 flex gap-2"
        />
      </div>

      <Section title="Request">
        <Row label="Request ID" value={req.id} mono />
        {/*
          Replay sits with the request: it acts on this row, and putting it at the bottom
          of a long panel would mean scrolling past everything else to find it.
        */}
        <ReplayCard requestId={req.id} originalModel={req.model} />
        <Row
          label="HTTP status"
          value={
            <Badge variant={statusOk ? "default" : "destructive"} className="tabular-nums">
              {req.statusCode ?? "-"}
            </Badge>
          }
        />
        <Row label="Endpoint" value="/v1/chat/completions" mono />
        <Row label="Method" value="POST" />
        <Row label="Streaming" value={req.ttftMs != null ? "Yes" : "No"} />
        <Row label="Protocol" value="openai-chat" />
        {/*
          Attribution. Rendered only when recorded: a dashboard call has no key
          behind it, and rows written before these columns were filled have none
          either, so a blank row would read as a bug. "-" is the documented
          rendering for a value that is genuinely absent.
        */}
        <Row label="API key" value={req.gatewayKeyPrefix ?? "-"} mono />
        <Row label="Client IP" value={req.clientIp ?? "-"} mono />
        <Row label="User agent" value={req.userAgent ?? "-"} />
        {req.error ? (
          <Row label="Error" value={<span className="text-destructive">{req.error}</span>} />
        ) : null}
      </Section>

      <Section title="Timing">
        <Row
          label="Time to first token"
          value={req.ttftMs != null ? formatDuration(req.ttftMs) : "-"}
        />
        <Row label="Duration" value={formatDuration(req.latencyMs)} />
        <Row
          label="Output rate"
          value={
            req.tokensPerSecond != null ? `${req.tokensPerSecond.toFixed(1)} tok/s` : "-"
          }
        />
      </Section>

      <Section title="Model">
        <Row label="Requested" value={req.model} mono />
        <Row
          label="Provider"
          value={providerLabels[toUrlName(req.provider)] ?? req.provider}
        />
      </Section>

      <Section title="Tokens">
        <Row label="Input" value={formatNumber(req.inputTokens)} />
        <Row label="Output" value={formatNumber(req.outputTokens)} />
        <Row label="Cache read" value={formatNumber(req.cacheReadTokens ?? 0)} />
        <Row label="Cache write" value={formatNumber(req.cacheWriteTokens ?? 0)} />
      </Section>

      <Section title="Cost">
        <Row
          label="Total"
          value={
            req.unpriced ? <Badge variant="outline">unpriced</Badge> : `$${req.cost.toFixed(6)}`
          }
        />
      </Section>

      {/* Naming what we do NOT have, so an empty panel is never mistaken for a bug
          — and so nobody assumes a fabricated reasoning/location value. */}
      <section className="px-5 py-4">
        <h4 className="mb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Not recorded
        </h4>
        <p className="text-xs text-muted-foreground">
          This gateway does not capture the following, so they are omitted rather than
          estimated:
        </p>
        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
          <li>· Reasoning-token split (the provider folds these into output tokens)</li>
          <li>· Client session (this gateway is stateless and holds none)</li>
          <li>· Request and response headers</li>
          <li>· Client location (the recorded client IP is not geolocated)</li>
        </ul>
      </section>
    </ScrollArea>
  )
}
