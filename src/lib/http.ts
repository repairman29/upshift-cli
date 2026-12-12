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
