/**
 * fetchWithRetry: bounded retries for registry GETs (npm, Yarn Berry, PyPI, crates.io, RubyGems).
 * Mocked fetch + an injected sleep keep these fast and deterministic; one test uses a real
 * never-answering server to prove the total wall time stays bounded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import {
  DEFAULT_HTTP_RETRIES,
  MAX_RETRY_DELAY_MS,
  fetchWithRetry,
  isTimeoutError,
  parseRetryAfter,
  resolveHttpRetries,
} from "./http.js";

const URL_ = "https://registry.npmjs.org/react";

/** Queue of responses (or errors) the mocked fetch hands out, one per call. */
type Reply = Response | Error | (() => Response);
/** Fresh copy of a reply per call (a consumed or cancelled Response can't be handed out twice). */
const fresh = (r: Response) => new Response(r.status === 200 ? '{"ok":true}' : `status ${r.status}`, r);
function mockFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    calls.push({ url: String(input), init });
    const next = replies.length > 1 ? replies.shift()! : replies[0];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : fresh(next);
  });
  return { calls, spy };
}

const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(code === 200 ? '{"ok":true}' : `status ${code}`, { status: code, headers });

function recordingSleep() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.UPSHIFT_HTTP_RETRIES;
  delete process.env.UPSHIFT_HTTP_TIMEOUT_MS;
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-12-13T10:00:00Z");
  it("reads delta-seconds (including fractions) as milliseconds", () => {
    expect(parseRetryAfter("2", now)).toBe(2000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("1.5", now)).toBe(1500);
  });
  it("reads an HTTP date relative to now, never negative", () => {
    expect(parseRetryAfter("Sun, 13 Dec 2026 10:00:03 GMT", now)).toBe(3000);
    expect(parseRetryAfter("Sun, 13 Dec 2026 09:59:00 GMT", now)).toBe(0);
  });
  it("returns null for missing or garbage values", () => {
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter("", now)).toBeNull();
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter("-5", now)).toBeNull();
  });
});

describe("resolveHttpRetries", () => {
  it("defaults to 2, honours UPSHIFT_HTTP_RETRIES (0 disables), caps at 5 and ignores junk", () => {
    expect(resolveHttpRetries()).toBe(DEFAULT_HTTP_RETRIES);
    process.env.UPSHIFT_HTTP_RETRIES = "0";
    expect(resolveHttpRetries()).toBe(0);
    process.env.UPSHIFT_HTTP_RETRIES = "99";
    expect(resolveHttpRetries()).toBe(5);
    process.env.UPSHIFT_HTTP_RETRIES = "-1";
    expect(resolveHttpRetries()).toBe(DEFAULT_HTTP_RETRIES);
    process.env.UPSHIFT_HTTP_RETRIES = "two";
    expect(resolveHttpRetries()).toBe(DEFAULT_HTTP_RETRIES);
  });
});

describe("fetchWithRetry", () => {
  it("returns the first response when it is fine (one call, no wait)", async () => {
    const { calls } = mockFetch(status(200));
    const { waits, sleep } = recordingSleep();
    const res = await fetchWithRetry(URL_, {}, { sleep });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("retries a 429 and honours Retry-After", async () => {
    const { calls } = mockFetch(status(429, { "Retry-After": "1" }), status(200));
    const { waits, sleep } = recordingSleep();
    const res = await fetchWithRetry(URL_, {}, { sleep });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  it("caps a long Retry-After at maxDelayMs (a registry asking for an hour can't stall CI)", async () => {
    mockFetch(status(429, { "Retry-After": "3600" }), status(200));
    const { waits, sleep } = recordingSleep();
    await fetchWithRetry(URL_, {}, { sleep });
    expect(waits).toEqual([MAX_RETRY_DELAY_MS]);

    mockFetch(status(503, { "Retry-After": "10" }), status(200));
    const second = recordingSleep();
    await fetchWithRetry(URL_, {}, { sleep: second.sleep, maxDelayMs: 250 });
    expect(second.waits).toEqual([250]);
  });

  it("backs off exponentially when there is no Retry-After", async () => {
    mockFetch(status(503), status(502), status(200));
    const { waits, sleep } = recordingSleep();
    const res = await fetchWithRetry(URL_, {}, { sleep });
    expect(res.status).toBe(200);
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(300);
    expect(waits[0]).toBeLessThan(450);
    expect(waits[1]).toBeGreaterThanOrEqual(600);
    expect(waits[1]).toBeLessThan(900);
  });

  it.each([429, 502, 503, 504])("retries %i", async (code) => {
    const { calls } = mockFetch(status(code), status(200));
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {} });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it.each([400, 401, 403, 404, 500])("does not retry %i (not transient)", async (code) => {
    const { calls } = mockFetch(status(code), status(200));
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {} });
    expect(res.status).toBe(code);
    expect(calls).toHaveLength(1);
  });

  it("returns the last 429 when retries run out (callers' !res.ok handling still applies)", async () => {
    const { calls } = mockFetch(status(429));
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {}, retries: 2 });
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(3);
  });

  it("cancels the body of each discarded response so connections are released", async () => {
    const cancelled: number[] = [];
    let n = 0;
    mockFetch(() => {
      n++;
      if (n === 3) return status(200);
      const stream = new ReadableStream({ cancel: () => void cancelled.push(n) });
      return new Response(stream, { status: 503 });
    });
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {} });
    expect(res.status).toBe(200);
    expect(cancelled).toEqual([1, 2]);
  });

  it("retries connection errors (reset, DNS) and then succeeds", async () => {
    const { calls } = mockFetch(new TypeError("fetch failed"), status(200));
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {} });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("throws the last connection error once retries run out", async () => {
    const { calls } = mockFetch(new TypeError("fetch failed"));
    await expect(fetchWithRetry(URL_, {}, { sleep: async () => {}, retries: 1 })).rejects.toThrow("fetch failed");
    expect(calls).toHaveLength(2);
  });

  it("never retries a timeout: a black-holed network costs one timeout, not three", async () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const { calls } = mockFetch(timeout, status(200));
    const err = await fetchWithRetry(URL_, {}, { sleep: async () => {} }).catch((e: unknown) => e);
    expect(isTimeoutError(err)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("never retries after the caller aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { calls } = mockFetch(new TypeError("fetch failed"), status(200));
    await expect(fetchWithRetry(URL_, { signal: ac.signal }, { sleep: async () => {} })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("never retries non-idempotent requests (POST)", async () => {
    const { calls } = mockFetch(status(503), status(200));
    const res = await fetchWithRetry(URL_, { method: "POST", body: "{}" }, { sleep: async () => {} });
    expect(res.status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("UPSHIFT_HTTP_RETRIES=0 turns retries off", async () => {
    process.env.UPSHIFT_HTTP_RETRIES = "0";
    const { calls } = mockFetch(status(429), status(200));
    const res = await fetchWithRetry(URL_, {}, { sleep: async () => {} });
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it("passes headers through and gives every attempt its own timeout signal", async () => {
    const { calls } = mockFetch(status(503), status(200));
    await fetchWithRetry(URL_, { headers: { Accept: "application/json" } }, { sleep: async () => {} });
    expect(calls.map((c) => (c.init?.headers as Record<string, string>).Accept)).toEqual([
      "application/json",
      "application/json",
    ]);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1].init?.signal).not.toBe(calls[0].init?.signal);
  });
});

describe("fetchWithRetry against a real never-answering server", () => {
  let server: http.Server;
  let base = "";
  const sockets = new Set<import("net").Socket>();
  let hits = 0;

  beforeAll(async () => {
    server = http.createServer(() => {
      hits++; // accept and never answer
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("gives up after one per-attempt timeout (UPSHIFT_HTTP_TIMEOUT_MS), well under the CI test timeout", async () => {
    process.env.UPSHIFT_HTTP_TIMEOUT_MS = "100";
    const started = Date.now();
    const err = await fetchWithRetry(`${base}/react`).catch((e: unknown) => e);
    expect(isTimeoutError(err)).toBe(true);
    expect(hits).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
