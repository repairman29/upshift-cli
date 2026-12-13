/**
 * Network helpers: every outbound registry / API call should be bounded so a
 * black-holed network (captive portal, dead proxy, air-gapped CI) degrades to
 * "unknown" instead of hanging the CLI forever.
 */

/** Default per-request timeout. Override with UPSHIFT_HTTP_TIMEOUT_MS. */
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

/** Resolve the request timeout, honouring a positive integer UPSHIFT_HTTP_TIMEOUT_MS. */
export function resolveHttpTimeoutMs(fallback: number = DEFAULT_HTTP_TIMEOUT_MS): number {
  const raw = process.env.UPSHIFT_HTTP_TIMEOUT_MS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n > 0) return n;
  }
  return fallback;
}

/**
 * `fetch` with a timeout. Rejects (like any network error) when the timeout
 * elapses, so existing `try { await fetch() } catch {}` call sites keep working.
 * A caller-provided `init.signal` is still honoured.
 */
export function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs?: number): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs ?? resolveHttpTimeoutMs());
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(url, { ...init, signal });
}

/** True when `err` is the abort/timeout raised by `fetchWithTimeout`. */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** Statuses worth retrying for an idempotent GET: rate limiting and transient gateway errors. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Default retries after the first attempt. Override with UPSHIFT_HTTP_RETRIES (0 disables). */
export const DEFAULT_HTTP_RETRIES = 2;
/** Longest wait between attempts, whatever `Retry-After` asks for. */
export const MAX_RETRY_DELAY_MS = 5_000;
const BASE_RETRY_DELAY_MS = 300;

export type RetryOptions = {
  /** Retries after the first attempt (default UPSHIFT_HTTP_RETRIES or 2). */
  retries?: number;
  /** Per-attempt timeout (default UPSHIFT_HTTP_TIMEOUT_MS or 10s). */
  timeoutMs?: number;
  /** Cap for any single wait between attempts (default 5s). */
  maxDelayMs?: number;
  /** Test hook: how to wait between attempts. */
  sleep?: (ms: number) => Promise<void>;
};

/** Resolve the retry count, honouring a non-negative integer UPSHIFT_HTTP_RETRIES (capped at 5). */
export function resolveHttpRetries(fallback: number = DEFAULT_HTTP_RETRIES): number {
  const raw = process.env.UPSHIFT_HTTP_RETRIES?.trim();
  if (raw && /^\d+$/.test(raw)) return Math.min(Number(raw), 5);
  return fallback;
}

/**
 * Milliseconds to wait according to a `Retry-After` header (delta-seconds or an HTTP date),
 * or null when it is absent or unparseable. Never negative.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  // An HTTP date always has letters ("Wed, 21 Oct 2015 07:28:00 GMT"); Date.parse("-5") is a year.
  if (!/[a-z]/i.test(v)) return null;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Exponential backoff with jitter for attempt n (0-based): ~300ms, ~600ms, ~1.2s ... */
function backoffMs(attempt: number): number {
  const base = BASE_RETRY_DELAY_MS * 2 ** attempt;
  return base + Math.floor(Math.random() * (base / 2));
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `fetchWithTimeout` plus bounded retries, for idempotent GETs to public registries (npm, PyPI,
 * crates.io) that rate-limit with 429 or blip with 502/503/504 under CI load.
 *
 * - Every attempt has its own timeout. A **timeout is not retried**: a black-holed network costs
 *   one timeout, not three, so scans in CI stay bounded.
 * - 429/502/503/504 and connection errors (reset, refused, DNS) are retried up to `retries` times.
 *   `Retry-After` is honoured, but never waits more than `maxDelayMs`.
 * - When retries run out, the last response is returned (so `!res.ok` handling still sees the 429)
 *   or the last error is thrown, like plain `fetch`.
 *
 * Worst case wall time: (retries + 1) × timeout + retries × maxDelay (default 3 × 10s + 2 × 5s).
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: RetryOptions = {}
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const retries = method === "GET" || method === "HEAD" ? Math.max(0, options.retries ?? resolveHttpRetries()) : 0;
  const maxDelay = options.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const sleep = options.sleep ?? realSleep;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchWithTimeout(url, init, options.timeoutMs);
    } catch (err) {
      // Timeouts and caller aborts are final; other network errors are transient.
      if (isTimeoutError(err) || init.signal?.aborted || attempt >= retries) throw err;
      await sleep(Math.min(backoffMs(attempt), maxDelay));
      continue;
    }
    if (!RETRYABLE_STATUS.has(res.status) || attempt >= retries) return res;
    const wait = parseRetryAfter(res.headers.get("retry-after")) ?? backoffMs(attempt);
    // Release the discarded response's connection. Not awaited: a cancel must never become a hang.
    res.body?.cancel().catch(() => {});
    await sleep(Math.min(wait, maxDelay));
  }
}
