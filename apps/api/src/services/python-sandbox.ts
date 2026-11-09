import type { ToolDefinition } from "@waypoint/types";
import { logger } from "@waypoint/utils";

/**
 * The Python sandbox: model-authored script execution in a dedicated container.
 *
 * This module is the gateway's client for it. The containment itself lives in
 * the sandbox container (see `docker/sandbox-python/` and its compose service):
 * read-only rootfs, tmpfs workdir, every capability dropped, internal-only
 * network (the sandbox can reach this api and nothing else), rlimits per run,
 * and a hard SIGKILL at the deadline. Nothing here relaxes those; the only
 * knobs this side turns are the deadline and how much output comes back.
 *
 * ## How it rides the tool loop
 *
 * Exactly like `web_search`: a gateway-owned built-in. The request must ask
 * for it (`python: true`), the route does not need an MCP permission for it,
 * and `partitionToolCalls` keeps its calls away from the caller's client —
 * which is what prevents the swallowed-call failure mode where the model asks
 * for a tool nobody runs and answers confidently from an error string.
 *
 * ## Why the sandbox being down is a tool RESULT, not a request failure
 *
 * A toggle that quietly breaks every turn when its container is missing would
 * make chat brittle for everyone because one feature is offline. Search made
 * the same choice: report the absence, let the model say so.
 */

const SANDBOX_URL = process.env.PYTHON_SANDBOX_URL ?? "";

/**
 * Milliseconds this side waits for the sandbox. The container clamps every
 * run into [0.5s, 30s] and answers inside that envelope; the fetch timeout is
 * the envelope plus transport slack, so a container at its own ceiling is not
 * cut off by the caller first.
 */
const FETCH_TIMEOUT_MS = 35_000;

/** The tool definition advertised to the model when python is on. */
export const PYTHON_TOOL = {
  name: "python",
  description:
    "Execute a short Python 3 script and see its output. Standard library " +
    "only: no numpy, pandas, requests or any pip package. The script has no " +
    "network access, no file persistence between runs, and must finish within " +
    "30 seconds. Use it for arithmetic, data reshaping, parsing text or JSON, " +
    "and small computations you would otherwise risk getting wrong by hand. " +
    "Print results with print(); the value of stdout is what comes back.",
  parameters: {
    type: "object" as const,
    properties: {
      code: {
        type: "string",
        description: "The Python source to run. Use print() to produce output.",
      },
      timeoutMs: {
        type: "number",
        description: "Optional wall-clock budget in milliseconds, 500 to 30000. Default 10000.",
      },
    },
    required: ["code"],
  },
} satisfies ToolDefinition;

export interface PythonRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  error?: string;
}

export function pythonSandboxConfigured(): boolean {
  return SANDBOX_URL.length > 0;
}

/**
 * Render one sandbox result as the tool text the model reads.
 *
 * Structured rather than flat stdout so a failed run is legible: the model
 * needs the exit status and stderr to correct its code on the next attempt,
 * and "(no output)" beats an empty string, which reads as a runner fault.
 */
export function pythonResultToToolText(result: PythonRunResult): string {
  const parts: string[] = [];
  const status = result.ok
    ? `exited 0 in ${result.durationMs}ms`
    : result.error
      ? `failed: ${result.error}`
      : `exited with code ${result.exitCode ?? "signal"} after ${result.durationMs}ms`;
  parts.push(`The script ${status}.`);
  parts.push(result.stdout.trim() ? `stdout:\n${result.stdout}` : "stdout: (empty)");
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr}`);
  if (result.truncated) parts.push("(output was truncated)");
  return parts.join("\n\n");
}

/**
 * Run one script in the sandbox container.
 *
 * Throws only for programming errors; a missing or erroring sandbox comes
 * back as a normal (failed) run so the tool loop can feed it to the model.
 */
export async function runPython(code: string, timeoutMs?: number): Promise<PythonRunResult> {
  if (!pythonSandboxConfigured()) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      truncated: false,
      error: "the python sandbox is not configured on this instance",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(`${SANDBOX_URL.replace(/\/$/, "")}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.warn(`PYTHON: sandbox answered ${res.status} — ${text.slice(0, 200)}`);
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - started,
        truncated: false,
        error: `sandbox rejected the run (HTTP ${res.status})`,
      };
    }
    const data = (await res.json()) as PythonRunResult;
    logger.info(
      `PYTHON: ran ${code.length}B in ${data.durationMs}ms — ok=${data.ok}${data.truncated ? " (truncated)" : ""}`,
    );
    return data;
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    logger.warn(`PYTHON: sandbox unreachable — ${aborted ? "timed out" : (err as Error)?.message}`);
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - started,
      truncated: false,
      error: aborted
        ? `the sandbox did not answer within ${FETCH_TIMEOUT_MS}ms`
        : "the python sandbox container is unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}
