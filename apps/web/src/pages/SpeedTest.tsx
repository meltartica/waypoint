/**
 * Connection speed test for the path between this browser and the Waypoint
 * gateway. It never calls a provider or measures model speed.
 */
import { useEffect, useRef, useState } from "react"
import { Loader2Icon, PlayIcon, RotateCwIcon } from "lucide-react"
import api from "@/lib/api"
import { Section, SectionHeader } from "@/components/section"
import { Button } from "@/components/ui/button"
import {
  formatLatencyMs,
  formatUploadDuration,
  SPEEDTEST_UPLOAD_BYTES,
  summarizeLatency,
  uploadSpeedMBps,
  type LatencySummary,
} from "@/lib/speedtest"

interface SpeedTestResult {
  latency: LatencySummary
  uploadMs: number
  uploadBytes: number
  edge: string | null
  location: string | null
}

type Stage = "idle" | "latency" | "upload" | "done"

const TIMED_REQUESTS = 5

function ResultRow({
  label,
  description,
  value,
}: {
  label: string
  description: string
  value: string
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-4 py-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        <p className="mt-1 text-xs/relaxed text-muted-foreground">{description}</p>
      </div>
      <span className="flex shrink-0 items-start gap-2 pt-0.5 text-sm font-medium tabular-nums">
        <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-400" />
        <span className="max-w-[45vw] text-right break-words sm:max-w-52">{value}</span>
      </span>
    </div>
  )
}

export default function SpeedTest() {
  const [running, setRunning] = useState(false)
  const [stage, setStage] = useState<Stage>("idle")
  const [result, setResult] = useState<SpeedTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const runningRef = useRef(false)
  const autoRanRef = useRef(false)

  const runTest = async () => {
    if (runningRef.current) return
    runningRef.current = true
    setRunning(true)
    setStage("latency")
    setError(null)
    setResult(null)
    try {
      const metaPromise = api
        .get("/speedtest/meta", { timeout: 30_000 })
        .then((response) => response.data?.data ?? null)
        .catch(() => null)
      const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`

      // One warm-up request absorbs connection setup and is not counted.
      await api.get("/speedtest/ping", { params: { t: `${nonce}-warm` }, timeout: 30_000 })

      const samples: number[] = []
      for (let index = 0; index < TIMED_REQUESTS; index += 1) {
        const started = performance.now()
        await api.get("/speedtest/ping", {
          params: { t: `${nonce}-${index}` },
          timeout: 30_000,
        })
        samples.push(performance.now() - started)
      }

      setStage("upload")
      const payload = new Uint8Array(SPEEDTEST_UPLOAD_BYTES)
      const uploadStarted = performance.now()
      await api.post("/speedtest/upload", payload, {
        headers: { "Content-Type": "application/octet-stream" },
        timeout: 120_000,
      })
      const uploadMs = performance.now() - uploadStarted
      const meta = await metaPromise

      setResult({
        latency: summarizeLatency(samples),
        uploadMs,
        uploadBytes: SPEEDTEST_UPLOAD_BYTES,
        edge: meta?.edge ?? null,
        location: meta?.location ?? null,
      })
      setStage("done")
    } catch (err: any) {
      setError(
        err?.response?.data?.error?.message ??
          err?.message ??
          "The speed test could not finish. Try again.",
      )
      setStage("idle")
    } finally {
      runningRef.current = false
      setRunning(false)
    }
  }

  useEffect(() => {
    if (autoRanRef.current) return
    autoRanRef.current = true
    void runTest()
    // Runs once on entry, matching the page's immediate readout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="w-full space-y-6">
      <div className="rounded-xl border bg-card p-4 sm:p-5">
          <p className="text-sm/relaxed text-muted-foreground">
            Inspired by the Speed Test in OpenCode. Runs a warm-up request, five timed requests
            and one 8 MB upload. Results are for this browser and this run only.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button size="sm" className="gap-1.5" onClick={() => void runTest()} disabled={running}>
              {running ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : result ? (
                <RotateCwIcon className="size-3.5" />
              ) : (
                <PlayIcon className="size-3.5" />
              )}
              {running ? "Running..." : result ? "Run again" : "Run test"}
            </Button>
            {running ? (
              <span className="text-xs text-muted-foreground" aria-live="polite">
                {stage === "upload" ? "Uploading 8 MB..." : "Measuring request latency..."}
              </span>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {error}
            </p>
          ) : null}
      </div>

      {result ? (
        <Section>
          <SectionHeader title="Results" />
          <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
            <ResultRow
              label="Request latency"
              description={`Median of ${TIMED_REQUESTS} requests. Range ${result.latency.minMs.toFixed(1)} to ${result.latency.maxMs.toFixed(1)} ms.`}
              value={formatLatencyMs(result.latency.medianMs)}
            />
            <ResultRow
              label="8 MB upload"
              description="Measures upload time for large or media-heavy requests."
              value={formatUploadDuration(result.uploadMs)}
            />
            <ResultRow
              label="Estimated upload speed"
              description="May delay large requests."
              value={`${uploadSpeedMBps(result.uploadBytes, result.uploadMs).toFixed(1)} MB/s`}
            />
            <ResultRow
              label="Cloudflare entry"
              description="The Cloudflare location this run entered the network through. It's near how your network reaches Cloudflare, not your city, and can change between runs."
              value={result.edge ?? "-"}
            />
            <ResultRow
              label="Approximate IP location"
              description="Where Cloudflare placed the IP address it saw, as a country or region. A proxy or VPN shows its exit, not yours."
              value={result.location ?? "-"}
            />
          </div>
          <div className="space-y-1 text-xs/relaxed text-muted-foreground">
            <p>Request latency may add to the time before a response starts.</p>
            <p>Large prompts or requests with images or media may take longer to start.</p>
          </div>
        </Section>
      ) : null}
    </div>
  )
}
