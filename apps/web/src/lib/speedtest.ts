/**
 * Pure helpers for the browser-to-gateway connection speed test.
 */
export const SPEEDTEST_UPLOAD_BYTES = 8 * 1024 * 1024

export interface LatencySummary {
  medianMs: number
  minMs: number
  maxMs: number
}

export function summarizeLatency(samples: number[]): LatencySummary {
  const sorted = samples.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) throw new Error("No latency samples")
  const middle = Math.floor(sorted.length / 2)
  const medianMs =
    sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  return { medianMs, minMs: sorted[0], maxMs: sorted[sorted.length - 1] }
}

export function formatLatencyMs(ms: number): string {
  return `${ms.toFixed(1)} ms`
}

export function formatUploadDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.round(ms)} ms`
}

/** Transfer rate in binary MB per second (the upload is 8 MB = 8 MiB). */
export function uploadSpeedMBps(bytes: number, durationMs: number): number {
  if (durationMs <= 0) return 0
  return bytes / (1024 * 1024) / (durationMs / 1000)
}
