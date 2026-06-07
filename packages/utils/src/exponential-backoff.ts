export interface BackoffOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  factor: number;
  jitter: boolean;
}

const DEFAULT_OPTIONS: BackoffOptions = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  factor: 2,
  jitter: true,
};

/**
 * Execute `fn` with exponential backoff on failure.
 * Returns the first successful result or throws after maxRetries.
 */
export async function exponentialBackoff<T>(
  fn: () => Promise<T>,
  partialOpts?: Partial<BackoffOptions>,
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...partialOpts };
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === opts.maxRetries) break;

      const delay = opts.baseDelayMs * Math.pow(opts.factor, attempt);
      const jittered = opts.jitter
        ? delay * (0.5 + Math.random() * 0.5)
        : delay;
      const clamped = Math.min(jittered, opts.maxDelayMs);

      await new Promise((r) => setTimeout(r, clamped));
    }
  }

  throw lastError ?? new Error("exponentialBackoff: unknown error");
}
