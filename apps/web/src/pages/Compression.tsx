import { useState, useEffect, useCallback } from "react"
import { FlaskConical, Shrink } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import api from "@/lib/api"
import { useSettings, useUpdateSettings } from "@/hooks/useSettings"

export default function Compression() {
  const { data: savedSettings } = useSettings()
  const updateSettings = useUpdateSettings()

  const [level, setLevel] = useState("lite")

  // Test panel
  const [testInput, setTestInput] = useState(
    "I think we should probably just fix the database connection first, and then we can go ahead and test the whole pipeline."
  )
  const [testOutput, setTestOutput] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ compressed: boolean; saved: number; techniquesUsed: string[] } | null>(null)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    const s = savedSettings?.compression
    if (s?.level) setLevel(s.level)
  }, [savedSettings])

  const saveSettings = useCallback(() => {
    updateSettings.mutate({ compression: { level } })
  }, [level, updateSettings])

  useEffect(() => {
    const timer = setTimeout(saveSettings, 500)
    return () => clearTimeout(timer)
  }, [saveSettings])

  const runTest = async () => {
    setTesting(true)
    try {
      const res = await api.post("/v1/compress", {
        text: testInput,
        mode: "on",
        level,
      })
      const d = res.data.data
      setTestOutput(d.text)
      setTestResult({
        compressed: d.compressed,
        saved: (d.originalTokens ?? 0) - (d.compressedTokens ?? 0),
        techniquesUsed: d.techniquesUsed,
      })
    } catch (e: any) {
      setTestOutput(`Error: ${e?.response?.data?.error?.message ?? e?.message ?? e}`)
      setTestResult(null)
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold">Compression</h2>
        <p className="text-sm text-muted-foreground">Rule-based message compression to cut token usage.</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shrink className="h-5 w-5" />
            Compression Settings
          </CardTitle>
          <CardDescription>
            Choose how aggressively messages are compressed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-2">
            <label className="text-sm font-medium">Intensity</label>
            <Select value={level} onValueChange={setLevel}>
              <SelectTrigger className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="lite">Lite</SelectItem>
                <SelectItem value="full">Full</SelectItem>
                <SelectItem value="ultra">Ultra</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground pt-1">
              Lite: No filler/hedging, keep articles. Full: Drop articles, collapse wordy phrases. Ultra: Also drop sentence-initial conjunctions.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Test panel */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FlaskConical className="h-5 w-5" />
            Test Compression
          </CardTitle>
          <CardDescription>
            Run the compressor on sample text.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Input
            value={testInput}
            onChange={(e) => setTestInput(e.target.value)}
            placeholder="Enter text to compress…"
          />
          <Button onClick={runTest} disabled={testing || !testInput.trim()}>
            {testing ? "Compressing…" : "Compress"}
          </Button>
          {testOutput !== null && (
            <div className="space-y-2">
              <div className="flex gap-4 text-xs text-muted-foreground">
                <span>Changed: {testResult?.compressed ? "yes" : "no"}</span>
                <span>Saved: {testResult?.saved} tokens</span>
                <span>Rules: {testResult?.techniquesUsed?.join(", ") ?? "—"}</span>
              </div>
              <div className="rounded-lg border bg-muted p-3 text-sm font-mono whitespace-pre-wrap">
                {testOutput}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}