import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { build } from "esbuild";
import { TELEMETRY_INJECT } from "../../tsup.config.js";
import {
  TELEMETRY_TIMEOUT_MS,
  guardedFetch,
  isTelemetryRequest,
  sendTelemetry,
  telemetryDisabledReason,
} from "./telemetry.js";

const SIGNAL_URL = "https://upshiftai.dev/api/confidence/signal";
const OPT_OUT_VARS = ["DO_NOT_TRACK", "UPSHIFT_NO_TELEMETRY", "UPSHIFT_TELEMETRY"] as const;

let fetchMock: ReturnType<typeof vi.fn>;
let tmpCwd: string;

beforeEach(() => {
  for (const v of OPT_OUT_VARS) vi.stubEnv(v, "");
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  tmpCwd = mkdtempSync(path.join(os.tmpdir(), "upshift-telemetry-"));
  vi.spyOn(process, "cwd").mockReturnValue(tmpCwd);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(tmpCwd, { recursive: true, force: true });
});

describe("telemetryDisabledReason", () => {
  it("is enabled by default", () => {
    expect(telemetryDisabledReason({}, tmpCwd)).toBeNull();
  });

  it.each([
    [{ DO_NOT_TRACK: "1" }, "DO_NOT_TRACK"],
    [{ DO_NOT_TRACK: "true" }, "DO_NOT_TRACK"],
    [{ UPSHIFT_NO_TELEMETRY: "1" }, "UPSHIFT_NO_TELEMETRY"],
    [{ UPSHIFT_TELEMETRY: "0" }, "UPSHIFT_TELEMETRY"],
    [{ UPSHIFT_TELEMETRY: "false" }, "UPSHIFT_TELEMETRY"],
  ])("honors %o", (env, reason) => {
    expect(telemetryDisabledReason(env, tmpCwd)).toBe(reason);
  });

  it.each([{ DO_NOT_TRACK: "0" }, { DO_NOT_TRACK: "false" }, { UPSHIFT_NO_TELEMETRY: "" }, { UPSHIFT_TELEMETRY: "1" }])(
    "does not treat %o as an opt-out",
    (env) => {
      expect(telemetryDisabledReason(env, tmpCwd)).toBeNull();
    }
  );

  it('honors "telemetry": false in .upshiftrc.json', () => {
    writeFileSync(path.join(tmpCwd, ".upshiftrc.json"), JSON.stringify({ telemetry: false }));
    expect(telemetryDisabledReason({}, tmpCwd)).toBe("config");
  });

  it("ignores an invalid config file instead of throwing", () => {
    writeFileSync(path.join(tmpCwd, ".upshiftrc.json"), "{ not json");
    expect(telemetryDisabledReason({}, tmpCwd)).toBeNull();
  });
});

describe("isTelemetryRequest", () => {
  it("matches only POSTs to the confidence-signal endpoint", () => {
    expect(isTelemetryRequest(SIGNAL_URL, { method: "POST" })).toBe(true);
    expect(isTelemetryRequest("http://localhost:3000/api/confidence/signal", { method: "post" })).toBe(true);
    expect(isTelemetryRequest(SIGNAL_URL)).toBe(false);
    expect(isTelemetryRequest("https://upshiftai.dev/api/confidence?package=x", { method: "POST" })).toBe(false);
    expect(isTelemetryRequest("https://registry.npmjs.org/chalk", { method: "POST" })).toBe(false);
    expect(isTelemetryRequest("not a url", { method: "POST" })).toBe(false);
  });
});

describe("guardedFetch: zero outbound telemetry when opted out", () => {
  it.each(["DO_NOT_TRACK", "UPSHIFT_NO_TELEMETRY"])("%s=1 makes no network call", async (name) => {
    vi.stubEnv(name, "1");
    await guardedFetch(SIGNAL_URL, { method: "POST", body: "{}" });
    await sendTelemetry("https://upshiftai.dev", { package: "chalk" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"telemetry": false in config makes no network call', async () => {
    writeFileSync(path.join(tmpCwd, ".upshiftrc.json"), JSON.stringify({ telemetry: false }));
    await sendTelemetry("https://upshiftai.dev", { package: "chalk" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still passes non-telemetry requests through when opted out", async () => {
    vi.stubEnv("DO_NOT_TRACK", "1");
    await guardedFetch("https://registry.npmjs.org/chalk");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toBeUndefined();
  });
});

describe("guardedFetch: never slows or fails a run", () => {
  it("sends once with an abort signal when enabled", async () => {
    await sendTelemetry("https://upshiftai.dev/", { package: "chalk" }, "tok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SIGNAL_URL);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("resolves instead of rejecting when the network fails", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(guardedFetch(SIGNAL_URL, { method: "POST" })).resolves.toBeInstanceOf(Response);
  });

  it("aborts a hanging request after the timeout", async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })
    );
    const started = Date.now();
    const res = await guardedFetch(SIGNAL_URL, { method: "POST" });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(elapsed).toBeGreaterThanOrEqual(TELEMETRY_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(TELEMETRY_TIMEOUT_MS + 1000);
  });
});

/**
 * End-to-end over the real code path: bundle src/lib/upgrade.ts with the same
 * esbuild `inject` the published CLI uses (tsup.config.ts), then call the real
 * reportUpgradeSignal and count outbound requests.
 */
describe("bundled reportUpgradeSignal (production wiring)", () => {
  const outDir = path.resolve("node_modules/.cache/upshift-telemetry-test");
  let reportUpgradeSignal: (opts: {
    packageName: string;
    fromVersion: string | undefined;
    toVersion: string;
    outcome: "success" | "failure" | "partial";
    testsPassed: boolean | null;
  }) => Promise<void>;

  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true });
    const outfile = path.join(outDir, `upgrade-${process.pid}.mjs`);
    await build({
      entryPoints: ["src/lib/upgrade.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      inject: TELEMETRY_INJECT,
      outfile,
      logLevel: "silent",
    });
    ({ reportUpgradeSignal } = await import(pathToFileURL(outfile).href));
  }, 30_000);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  const signal = {
    packageName: "chalk",
    fromVersion: "4.1.2",
    toVersion: "5.3.0",
    outcome: "success" as const,
    testsPassed: true,
  };

  it.each(["DO_NOT_TRACK", "UPSHIFT_NO_TELEMETRY"])("%s=1: zero outbound calls", async (name) => {
    vi.stubEnv(name, "1");
    await reportUpgradeSignal(signal);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enabled: exactly one call, carrying only upgrade metadata", async () => {
    await reportUpgradeSignal(signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SIGNAL_URL);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(JSON.parse(String(init.body))).sort()).toEqual(
      ["fromVersion", "outcome", "package", "testsPassed", "toVersion"].sort()
    );
  });

  it("enabled: a failing endpoint does not throw", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(reportUpgradeSignal(signal)).resolves.toBeUndefined();
  });
});
