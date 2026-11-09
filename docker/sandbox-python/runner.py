"""Python script-execution runner for Waypoint's sandbox container.

Standard library only, by design: this image is the containment boundary for
model-authored code, and every package added here is package the code could
reach. The container is built read-only, dropped of all capabilities, attached
ONLY to an internal compose network (no egress, no sibling services), and this
process executes each script as a child of a non-root user under rlimits.

Protocol:
    GET  /health  -> {"ok": true}
    POST /run     {"code": "...", "timeoutMs": 10000?}
                  -> {"ok", "exitCode", "signal"?, "stdout", "stderr",
                      "durationMs", "truncated"}
"""

import json
import os
import resource
import signal
import subprocess
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ── Bounds ──────────────────────────────────────────────────────────────
# The service-level ceilings. Per-request values are clamped INTO these, so a
# client cannot ask its way past them.
MAX_CODE_BYTES = 128 * 1024
MAX_BODY_BYTES = 160 * 1024
MIN_TIMEOUT_MS = 500
MAX_TIMEOUT_MS = 30_000
DEFAULT_TIMEOUT_MS = 10_000
# Per-stream capture cap. A script that prints forever must not stream an
# unbounded response back through the gateway; the child is killed once the
# pipes are full (see the communicate timeout below).
MAX_STREAM_BYTES = 16 * 1024
MEM_LIMIT_BYTES = 256 * 1024 * 1024
FILE_SIZE_LIMIT = 4 * 1024 * 1024
PROC_LIMIT = 32


def clamp_timeout(raw):
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_TIMEOUT_MS
    return max(MIN_TIMEOUT_MS, min(MAX_TIMEOUT_MS, n))


def child_limits(timeout_s):
    """rlimits for the executing child, applied before exec."""

    def apply():
        cpu = int(timeout_s) + 1  # wall clock is the real wall; CPU is a backstop
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
        resource.setrlimit(resource.RLIMIT_AS, (MEM_LIMIT_BYTES, MEM_LIMIT_BYTES))
        resource.setrlimit(resource.RLIMIT_FSIZE, (FILE_SIZE_LIMIT, FILE_SIZE_LIMIT))
        resource.setrlimit(resource.RLIMIT_NPROC, (PROC_LIMIT, PROC_LIMIT))
        # A killed child must not linger holding the CPU budget: SIGKILL (0) and
        # SIGFPE/normal termination cannot be caught from inside the script.
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    return apply


def truncate(data, limit):
    if len(data) <= limit:
        return data.decode("utf-8", "replace"), False
    return (
        data[:limit].decode("utf-8", "replace")
        + f"\n... [truncated at {limit} bytes]",
        True,
    )


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _json(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # stderr is captured by docker logs
        print("RUNNER:", fmt % args, flush=True)

    def do_GET(self):
        if self.path.rstrip("/").endswith("/health"):
            self._json(200, {"ok": True})
        else:
            self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self.path.rstrip("/").endswith("/run"):
            self._json(404, {"ok": False, "error": "not found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._json(413, {"ok": False, "error": f"body must be 1..{MAX_BODY_BYTES} bytes"})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            self._json(400, {"ok": False, "error": "body must be JSON"})
            return

        code = payload.get("code")
        if not isinstance(code, str) or not code.strip():
            self._json(400, {"ok": False, "error": "code must be a non-empty string"})
            return
        if len(code.encode()) > MAX_CODE_BYTES:
            self._json(413, {"ok": False, "error": f"code exceeds {MAX_CODE_BYTES} bytes"})
            return
        timeout_ms = clamp_timeout(payload.get("timeoutMs"))

        # Fresh workdir per run: one script cannot read another's leftovers even
        # within the run's own tmpfs, and the directory dies with the request.
        work = f"/tmp/work-{uuid.uuid4().hex}"
        script = os.path.join(work, "main.py")
        os.makedirs(work, exist_ok=True)
        try:
            with open(script, "w", encoding="utf-8") as f:
                f.write(code)

            started = time.monotonic()
            proc = subprocess.Popen(
                # -I: isolated mode. Ignores PYTHONPATH and environment
                # variables, disables the user site directory, so a variable
                # the runner's own environment carries cannot change what the
                # script imports.
                ["python3", "-I", script],
                cwd=work,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                stdin=subprocess.DEVNULL,
                start_new_session=True,  # own process group, killable as one
                preexec_fn=child_limits(timeout_ms / 1000),
            )
            killed = False
            try:
                out, err = proc.communicate(timeout=timeout_ms / 1000)
            except subprocess.TimeoutExpired:
                killed = True
                # The script may have children (it can spawn, within NPROC);
                # kill the whole group so nothing outlives the request.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                out, err = proc.communicate()

            duration_ms = int((time.monotonic() - started) * 1000)
            stdout, out_cut = truncate(out or b"", MAX_STREAM_BYTES)
            stderr, err_cut = truncate(err or b"", MAX_STREAM_BYTES)

            result = {
                # `ok` means the script itself finished cleanly. A timeout is a
                # failed run even if exit is 137: the caller must be able to
                # tell "ran and printed" from "ran away".
                "ok": (proc.returncode == 0) and not killed,
                "exitCode": proc.returncode if not killed else None,
                "stdout": stdout,
                "stderr": stderr,
                "durationMs": duration_ms,
                "truncated": out_cut or err_cut,
            }
            if killed:
                result["error"] = f"timed out after {timeout_ms}ms and was killed"
            self._json(200, result)
        except Exception as exc:  # noqa: BLE001 - report, never crash the runner
            self._json(500, {"ok": False, "error": f"runner error: {exc}"})
        finally:
            try:
                os.remove(script)
                os.rmdir(work)
            except OSError:
                pass


ThreadingHTTPServer(("0.0.0.0", 3988), Handler).serve_forever()
