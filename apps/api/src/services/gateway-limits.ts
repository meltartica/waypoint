import { protocolErrorEnvelope, type Protocol } from "./protocol-errors.js";
import { settingNumber } from "./instance-settings.js";

/**
 * Admission control for the generation surfaces.
 *
 * Two cheap, process-local guards, both of which exist so that a burst degrades
 * predictably instead of taking the process down:
 *
 *  1. A **concurrency cap**. A streaming generation holds a socket, an upstream
 *     connection and a provider account for as long as the model takes to
 *     answer, so concurrency is the scarce resource, not requests per second.
 *     Past the cap we answer 429 with `Retry-After` immediately, which is a
 *     response the caller's own retry logic understands, rather than accepting
 *     the request and making every in-flight request slower.
 *  2. A **body-size cap**. Request bodies carry base64 attachments, so one
 *     unbounded request can allocate hundreds of MB in the process before any
 *     routing has happened.
 *
 * Deliberately NOT here: rate limiting. That is per-caller policy
 * (`GatewayKey.rateLimits`) and belongs with identity, not with process
 * capacity. This file knows nothing about who is calling.
 *
 * Concurrency is counted per PROCESS. With replicas that is the honest semantic:
 * each replica admits up to GATEWAY_MAX_INFLIGHT generations, so the effective
 * ceiling is replicas x cap. Sharing it would mean a Redis round trip on every
 * request, which is a worse trade than slightly over-admitting.
 *
 * WHERE IT RUNS, and why it is not middleware: the slot must be held until the
 * response STREAM ends, which means replacing the response body. That can only be
 * done at the outermost boundary - `withAdmission` in `index.ts`, around
 * `app.fetch`. Returning a new `Response` from Hono middleware does NOT work:
 * Hono's `Context.res` setter re-wraps it with `new Response(res.body, res)`, and
 * in Bun the second wrapper ends up over a locked, already-adopted stream, so the
 * caller gets `Body already used` instead of a reply. Measured, not assumed.
 */

/**
 * Concurrent generations one process will accept before answering 429.
 *
 * Read from the settings snapshot on every call rather than frozen at import, so changing it
 * in the dashboard takes effect without a redeploy. The environment variable is not read
 * here any more: it seeds the setting's DEFAULT in `instance-settings.ts`, so an
 * env-configured deployment keeps its value and a database row overrides it.
 */
function readMaxInFlight(): number {
  const configured = settingNumber("gateway.maxInflight", 0);
  // 0 is the documented "no limit"; anything below 1 that is not 0 is nonsense.
  if (configured === 0) return 256;
  const raw = Number(configured);
  /*
   * A malformed or nonsensical value falls back to the default with a warning
   * rather than disabling the cap. Silently admitting unlimited concurrency is
   * exactly the failure this guard exists to prevent, so it is not a safe
   * interpretation of "the operator typed something we did not understand".
   */
  if (!Number.isFinite(raw) || raw < 1) return 256;
  return Math.floor(raw);
}

/*
 * A getter, not a constant: the value is a setting now, and a snapshot read on every
 * request is the price of not needing a restart to change a limit.
 */
export const maxInFlight = () => readMaxInFlight();

/** Largest request body accepted on a generation surface, in bytes. */
function readMaxBodyBytes(): number {
  const mb = settingNumber("gateway.maxBodyMb", 25);
  const effective = Number.isFinite(mb) && mb > 0 ? mb : 25;
  return Math.floor(effective * 1024 * 1024);
}

/* maxInFlight and maxBodyBytes() are getters for the same reason: both are settings. */
export const maxBodyBytes = () => readMaxBodyBytes();

let inFlight = 0;
let rejected = 0;
let tooLarge = 0;

export function inFlightSnapshot(): {
  inFlight: number;
  maxInFlight: number;
  rejected: number;
  tooLarge: number;
} {
  return { inFlight, maxInFlight: maxInFlight(), rejected, tooLarge };
}

/**
 * Which requests consume a generation slot, and whose error envelope to use.
 *
 * Everything not listed is untouched by this file: listings, the dashboard, MCP
 * tool calls and health checks do not generate, so capping them would reject
 * cheap traffic to protect an expensive resource that is not in use.
 */
function generationProtocol(path: string): Protocol | null {
  if (path === "/v1/chat/completions" || path === "/v1/responses" || path === "/chat/incognito") return "openai";
  if (path === "/v1/messages") return "anthropic";
  // `/v1beta/models/<model>:generateContent` and `:streamGenerateContent`. The
  // listing and countTokens are separate paths and cost nothing.
  if (path.startsWith("/v1beta/models/")) return "gemini";
  if (path === "/api/chat" || path === "/api/generate") return "ollama";
  return null;
}

/**
 * Is this a path that generates?
 *
 * Exported for the per-key concurrency cap, which must apply to exactly the same
 * set of requests this file already holds a slot for. If it applied anywhere else,
 * a key's counter could be incremented on a request whose response body is never
 * wrapped, and the slot would never be released.
 */
export function isGenerationPath(path: string): boolean {
  return generationProtocol(path) !== null;
}

/**
 * Callbacks to run when a request is TRULY over — when its response stream ends,
 * not when the handler returns.
 *
 * The per-key concurrency cap needs this: a stream holds its slot for as long as
 * the model is thinking, and Hono middleware cannot wrap the response body to
 * observe the end (Bun re-wraps it into a locked stream — see the note at the top
 * of this file). `withAdmission` is the only code that sees the real end, so it
 * drains these.
 *
 * Keyed by the Request object, and registered by `requireCaller` while
 * `app.fetch` is running, i.e. before `withAdmission` wraps the response. The
 * identity holds across the size guard's body rebind because both sides use the
 * object `checkAdmission` returns.
 */
const requestEnds = new WeakMap<Request, (() => void)[]>();

export function onRequestEnd(request: Request, release: () => void): void {
  const existing = requestEnds.get(request);
  if (existing) existing.push(release);
  else requestEnds.set(request, [release]);
}

function endRequest(request: Request): void {
  const releases = requestEnds.get(request);
  if (!releases) return;
  // Deleted first, so a second call (completion, then cancellation) is a no-op
  // rather than a double release.
  requestEnds.delete(request);
  for (const release of releases) release();
}

/**
 * Concurrent generations per gateway key.
 *
 * `GatewayKey.maxSessions` was stored, editable in the dashboard, and read by
 * nothing. Its field said "concurrent sticky sessions", which this gateway cannot
 * have — it is stateless and holds no session — so it is enforced as the only
 * thing it can mean here: how many requests that key may have in flight at once.
 * The UI is relabelled to match; the stored column name is unchanged.
 *
 * 0 (the default) means unlimited, and a malformed value means unlimited too: a
 * bad number must not lock a key out of the gateway.
 *
 * The key id is treated as an opaque bucket label. The POLICY (how many) is not
 * decided here — the caller passes it in — so this file still owns only "how much
 * is in flight", never "who may do what".
 */
const keyInFlight = new Map<string, number>();

export interface ConcurrencyOutcome {
  allowed: boolean;
  inFlight: number;
  limit: number;
}

function parseMaxConcurrency(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

export function enforceConcurrencyLimit(
  request: Request,
  keyId: string | null,
  storedMax: unknown,
): ConcurrencyOutcome {
  const limit = parseMaxConcurrency(storedMax);
  // A dashboard JWT has no key, and a key with no cap is unlimited.
  if (!keyId || limit === null) return { allowed: true, inFlight: 0, limit: 0 };

  const inFlight = keyInFlight.get(keyId) ?? 0;
  if (inFlight >= limit) return { allowed: false, inFlight, limit };

  keyInFlight.set(keyId, inFlight + 1);
  onRequestEnd(request, () => {
    const current = keyInFlight.get(keyId) ?? 0;
    if (current <= 1) keyInFlight.delete(keyId);
    else keyInFlight.set(keyId, current - 1);
  });

  return { allowed: true, inFlight: inFlight + 1, limit };
}

/** Keys currently holding a concurrency slot. Counters only, never ids. */
export function concurrencySnapshot(): { trackedKeys: number } {
  return { trackedKeys: keyInFlight.size };
}

function errorResponse(
  protocol: Protocol,
  status: 413 | 429,
  message: string,
  options?: { code?: string; retryAfterSeconds?: number },
): Response {
  const envelope = protocolErrorEnvelope(protocol, message, status, { code: options?.code });
  const headers: Record<string, string> = { ...envelope.headers };
  // 429 is the one a client retries blindly, so it is the one that gets the hint.
  // `Retry-After` is in seconds.
  if (options?.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(options.retryAfterSeconds);
  }
  return new Response(JSON.stringify(envelope.body), { status, headers });
}

type Admission =
  | { kind: "pass" }
  | { kind: "reject"; response: Response }
  | { kind: "admitted"; release: () => void };

/**
 * Read at most `limit + 1` bytes, or null once the body is over `limit`.
 *
 * This is not the fast path - a declared `Content-Length` is checked first and
 * needs no read. It exists because a request is NOT guaranteed to declare its
 * size: a chunked or HTTP/2 body has no `Content-Length` at all, and Bun's own
 * `new Request(url, { body })` does not set one either. A size cap that only
 * reads a header would therefore be trivially bypassable by any client that
 * streams its body, which is exactly the client worth capping.
 *
 * Buffering here costs nothing extra in practice: every generation route already
 * reads the whole JSON body (`c.req.json()`) before doing anything, so the bytes
 * end up in memory either way. The difference is that this caps HOW MANY, and the
 * cap is enforced before a concurrency slot is taken.
 */
async function readBounded(body: ReadableStream<Uint8Array>, limit: number): Promise<ArrayBuffer | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        over = true;
        break;
      }
      chunks.push(value);
    }
  } finally {
    if (over) {
      // Stop reading; nothing further is wanted, and the sender should not be
      // made to finish writing a body we have already rejected.
      await reader.cancel().catch(() => {});
    }
  }
  if (over) return null;

  // An ArrayBuffer rather than a view: it is what `BodyInit` accepts without a
  // cast, and `new Request(request, { body })` keeps the original headers.
  const out = new ArrayBuffer(total);
  const view = new Uint8Array(out);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function checkAdmission(
  request: Request,
): Promise<{ admission: Admission; request: Request }> {
  if (request.method !== "POST") return { admission: { kind: "pass" }, request };
  const protocol = generationProtocol(new URL(request.url).pathname);
  if (!protocol) return { admission: { kind: "pass" }, request };

  const rejectLarge = (bytes: number): Admission => {
    tooLarge++;
    return {
      kind: "reject",
      response: errorResponse(
        protocol,
        413,
        `Request body is ${Math.ceil(bytes / 1048576)} MB, over the ${Math.floor(maxBodyBytes() / 1048576)} MB limit.`,
        { code: "request_too_large" },
      ),
    };
  };

  /*
   * Size before capacity: a body we will not accept must not occupy a slot.
   * The declared size is free to check; when there is none, the body is read up
   * to the cap and rebound onto the request so the route still sees it.
   */
  const declared = Number(request.headers.get("content-length"));
  if (declared > 0 && declared > maxBodyBytes()) {
    return { admission: rejectLarge(declared), request };
  }

  if (!(declared > 0) && request.body) {
    const bytes = await readBounded(request.body, maxBodyBytes());
    if (bytes === null) return { admission: rejectLarge(maxBodyBytes() + 1), request };
    // The original body is consumed at this point, so the request handed on must
    // carry the bytes we read.
    request = new Request(request, { body: bytes });
  }

  if (inFlight >= maxInFlight() ) {
    rejected++;
    return {
      admission: {
        kind: "reject",
        response: errorResponse(
          protocol,
          429,
          `The gateway is at its limit of ${maxInFlight} concurrent requests. Retry shortly.`,
          { retryAfterSeconds: 1 },
        ),
      },
      request,
    };
  }

  inFlight++;
  let released = false;
  return {
    admission: {
      kind: "admitted",
      release: () => {
        // Idempotent: normal completion and cancellation can both fire, and a
        // double release would drift the counter below the real concurrency until
        // the cap stopped rejecting anything.
        if (released) return;
        released = true;
        inFlight--;
      },
    },
    request,
  };
}

/**
 * Re-emit a response body through a stream that releases the slot when it ends.
 *
 * Every exit path releases: normal completion (`done`), cancellation (the client
 * hung up, or the runtime tore the stream down) and a mid-flight body error. A
 * slot leaked here is worse than a missed rejection - it would shrink the
 * effective cap by one, permanently, until the process restarted.
 */
function countedResponse(res: Response, release: () => void): Response {
  if (!res.body) {
    release();
    return res;
  }

  const reader = res.body.getReader();
  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });

  return new Response(counted, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * The single entry point, called from `index.ts` around `app.fetch`.
 *
 * `produce` receives the request rather than closing over it, because the size
 * guard may have had to read the body and rebind it. Passing the application in
 * as a function keeps this module free of Hono and of the route graph, so the
 * accounting can be reasoned about (and exercised) on its own.
 */
export async function withAdmission(
  request: Request,
  produce: (request: Request) => Promise<Response>,
): Promise<Response> {
  const checked = await checkAdmission(request);
  const { admission } = checked;

  /*
   * Everything this request has claimed, released together: the global slot (when
   * one was taken) and the per-key concurrency slot registered by `requireCaller`
   * while the application was running.
   *
   * A non-generation path takes no global slot and cannot register a per-key one
   * (the cap only applies where `isGenerationPath` is true), so it is passed
   * straight through with no body wrapping.
   */
  const releaseAll = () => {
    if (admission.kind === "admitted") admission.release();
    endRequest(checked.request);
  };

  if (admission.kind === "reject") return admission.response;
  if (admission.kind === "pass") return produce(checked.request);

  try {
    return countedResponse(await produce(checked.request), releaseAll);
  } catch (err) {
    // A handler that threw still consumed a slot, and the error response the
    // error handler builds will not go through `countedResponse`.
    releaseAll();
    throw err;
  }
}
