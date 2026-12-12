import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { fetchWithTimeout, isTimeoutError, resolveHttpTimeoutMs, DEFAULT_HTTP_TIMEOUT_MS } from "./http.js";

// A server that accepts the connection and never answers: the "black-holed network" case
// (dead proxy, captive portal) where plain fetch() would hang the CLI indefinitely.
let server: http.Server;
let base = "";
const sockets = new Set<import("net").Socket>();

beforeAll(async () => {
  server = http.createServer((req) => {
    if (req.url === "/ok") req.socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    // else: never respond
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

afterEach(() => {
  delete process.env.UPSHIFT_HTTP_TIMEOUT_MS;
});

describe("fetchWithTimeout", () => {
  it("rejects with a timeout error instead of hanging when the server never answers", async () => {
    const started = Date.now();
    const err = await fetchWithTimeout(`${base}/hang`, {}, 150).catch((e: unknown) => e);
    expect(isTimeoutError(err)).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("returns the response normally when the server answers in time", async () => {
    const res = await fetchWithTimeout(`${base}/ok`, {}, 2000);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("honours UPSHIFT_HTTP_TIMEOUT_MS when no explicit timeout is passed", async () => {
    process.env.UPSHIFT_HTTP_TIMEOUT_MS = "120";
    const err = await fetchWithTimeout(`${base}/hang`).catch((e: unknown) => e);
    expect(isTimeoutError(err)).toBe(true);
  });

  it("still honours a caller-supplied abort signal", async () => {
    const ac = new AbortController();
    const p = fetchWithTimeout(`${base}/hang`, { signal: ac.signal }, 10_000);
    ac.abort();
    await expect(p).rejects.toThrow();
  });

  it("rejects (does not hang) when the host refuses the connection — offline mode", async () => {
    // Port 9 (discard) on loopback is closed in CI containers → ECONNREFUSED.
    await expect(fetchWithTimeout("http://127.0.0.1:9/", {}, 2000)).rejects.toThrow();
  });
});

describe("resolveHttpTimeoutMs", () => {
  it("defaults when unset, ignores junk / zero / negative values", () => {
    expect(resolveHttpTimeoutMs()).toBe(DEFAULT_HTTP_TIMEOUT_MS);
    for (const bad of ["", "abc", "0", "-5", "1.5"]) {
      process.env.UPSHIFT_HTTP_TIMEOUT_MS = bad;
      expect(resolveHttpTimeoutMs()).toBe(DEFAULT_HTTP_TIMEOUT_MS);
    }
    process.env.UPSHIFT_HTTP_TIMEOUT_MS = " 2500 ";
    expect(resolveHttpTimeoutMs()).toBe(2500);
  });
});
