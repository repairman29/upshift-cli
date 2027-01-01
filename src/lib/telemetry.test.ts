import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { build } from "esbuild";
import {
  TELEMETRY_TIMEOUT_MS,
  hasCustomRegistry,
  isTelemetryEnabled,
  isTelemetryRequest,
  sendTelemetry,
  sendTelemetryRequest,
  telemetryDisabledReason,
} from "./telemetry.js";
import { fetchConfidence } from "./suggest.js";

const SELF_HOSTED_API = "https://telemetry.example.test";
const SIGNAL_URL = `${SELF_HOSTED_API}/api/confidence/signal`;
const TELEMETRY_VARS = [
  "DO_NOT_TRACK",
  "UPSHIFT_NO_TELEMETRY",
  "UPSHIFT_TELEMETRY",
  "UPSHIFT_API_URL",
  "CI",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
] as const;

let fetchMock: ReturnType<typeof vi.fn>;
let tmpCwd: string;

beforeEach(() => {
  for (const v of TELEMETRY_VARS) vi.stubEnv(v, "");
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

describe("telemetryDisabledReason & isTelemetryEnabled (100% default-off)", () => {
  it("is disabled by default (default_off)", () => {
    expect(telemetryDisabledReason({}, tmpCwd)).toBe("default_off");
    expect(isTelemetryEnabled({}, tmpCwd)).toBe(false);
  });

  it("stays disabled when UPSHIFT_TELEMETRY=1 is set WITHOUT UPSHIFT_API_URL", () => {
    expect(telemetryDisabledReason({ UPSHIFT_TELEMETRY: "1" }, tmpCwd)).toBe("missing_api_url");
    expect(isTelemetryEnabled({ UPSHIFT_TELEMETRY: "1" }, tmpCwd)).toBe(false);
  });

  it("stays disabled when UPSHIFT_API_URL is set WITHOUT explicit opt-in", () => {
    expect(telemetryDisabledReason({ UPSHIFT_API_URL: SELF_HOSTED_API }, tmpCwd)).toBe("default_off");
    expect(isTelemetryEnabled({ UPSHIFT_API_URL: SELF_HOSTED_API }, tmpCwd)).toBe(false);
  });

  it("enables ONLY when explicitly opted in (env or config) AND UPSHIFT_API_URL is set AND not in CI", () => {
    expect(isTelemetryEnabled({ UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API }, tmpCwd, "chalk")).toBe(
      true
    );
    expect(isTelemetryEnabled({ UPSHIFT_TELEMETRY: "true", UPSHIFT_API_URL: SELF_HOSTED_API }, tmpCwd, "chalk")).toBe(
      true
    );

    writeFileSync(path.join(tmpCwd, ".upshiftrc.json"), JSON.stringify({ telemetry: true }));
    expect(isTelemetryEnabled({ UPSHIFT_API_URL: SELF_HOSTED_API }, tmpCwd, "chalk")).toBe(true);
  });

  it.each([
    [{ DO_NOT_TRACK: "1", UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API }, "DO_NOT_TRACK"],
    [{ UPSHIFT_NO_TELEMETRY: "1", UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API }, "UPSHIFT_NO_TELEMETRY"],
    [{ CI: "true", UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API }, "CI"],
    [{ CI: "1", UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API }, "CI"],
    [{ UPSHIFT_TELEMETRY: "0", UPSHIFT_API_URL: SELF_HOSTED_API }, "UPSHIFT_TELEMETRY"],
    [{ UPSHIFT_TELEMETRY: "false", UPSHIFT_API_URL: SELF_HOSTED_API }, "UPSHIFT_TELEMETRY"],
  ])("opt-out / CI guard overrides opt-in: %o -> %s", (env, reason) => {
    writeFileSync(path.join(tmpCwd, ".upshiftrc.json"), JSON.stringify({ telemetry: true }));
    expect(telemetryDisabledReason(env, tmpCwd)).toBe(reason);
    expect(isTelemetryEnabled(env, tmpCwd)).toBe(false);
  });

  it('never sends telemetry for `"private": true` package.json projects', () => {
    writeFileSync(path.join(tmpCwd, "package.json"), JSON.stringify({ name: "secret-app", private: true }));
    const env = { UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API };
    expect(telemetryDisabledReason(env, tmpCwd, "chalk")).toBe("private_package");
    expect(isTelemetryEnabled(env, tmpCwd, "chalk")).toBe(false);
  });

  it("never sends telemetry or confidence queries for @scope/* packages when a custom registry is configured", () => {
    writeFileSync(path.join(tmpCwd, "package.json"), JSON.stringify({ name: "public-app", private: false }));
    writeFileSync(path.join(tmpCwd, ".npmrc"), "registry=https://npm.pkg.github.com/\n");
    expect(hasCustomRegistry(tmpCwd, {})).toBe(true);

    const env = { UPSHIFT_TELEMETRY: "1", UPSHIFT_API_URL: SELF_HOSTED_API };
    expect(telemetryDisabledReason(env, tmpCwd, "@acme/internal-sdk")).toBe("scoped_custom_registry");
    expect(isTelemetryEnabled(env, tmpCwd, "@acme/internal-sdk")).toBe(false);
    // Public unscoped package in a non-private repo still allowed if opted in
    expect(isTelemetryEnabled(env, tmpCwd, "chalk")).toBe(true);
  });
});

describe("isTelemetryRequest", () => {
  it("matches only POSTs to the confidence-signal endpoint", () => {
    expect(isTelemetryRequest(SIGNAL_URL, { method: "POST" })).toBe(true);
    expect(isTelemetryRequest("http://localhost:3000/api/confidence/signal", { method: "post" })).toBe(true);
    expect(isTelemetryRequest(SIGNAL_URL)).toBe(false);
    expect(isTelemetryRequest(`${SELF_HOSTED_API}/api/confidence?package=x`, { method: "POST" })).toBe(false);
    expect(isTelemetryRequest("not a url", { method: "POST" })).toBe(false);
  });
});

describe("default runs make ZERO outbound telemetry or confidence calls", () => {
  it("sendTelemetry and fetchConfidence make zero network calls by default", async () => {
    await sendTelemetry(SELF_HOSTED_API, { package: "chalk" }, { cwd: tmpCwd });
    const conf = await fetchConfidence("chalk", "4.1.2", "5.3.0", tmpCwd);
    expect(conf).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends with abort timeout when explicitly opted in + UPSHIFT_API_URL is set, and never throws on timeout/failure", async () => {
    vi.stubEnv("UPSHIFT_TELEMETRY", "1");
    vi.stubEnv("UPSHIFT_API_URL", SELF_HOSTED_API);

    await sendTelemetry(SELF_HOSTED_API, { package: "chalk" }, { cwd: tmpCwd });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SIGNAL_URL);
    expect(init.signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockImplementationOnce(
      (_u: string, reqInit: RequestInit) =>
        new Promise((_resolve, reject) => {
          reqInit.signal?.addEventListener("abort", () => reject(reqInit.signal?.reason));
        })
    );
    const started = Date.now();
    const res = await sendTelemetryRequest(SIGNAL_URL, { method: "POST" }, { cwd: tmpCwd });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(elapsed).toBeGreaterThanOrEqual(TELEMETRY_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(TELEMETRY_TIMEOUT_MS + 1500);
  });
});

describe("source and bundled reportUpgradeSignal behave identically without fetch shimming", () => {
  const outDir = path.resolve("node_modules/.cache/upshift-telemetry-test");
  let bundledReportUpgradeSignal: typeof import("./upgrade.js").reportUpgradeSignal;

  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true });
    const outfile = path.join(outDir, `upgrade-${process.pid}.mjs`);
    await build({
      entryPoints: ["src/lib/upgrade.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      outfile,
      logLevel: "silent",
    });
    ({ reportUpgradeSignal: bundledReportUpgradeSignal } = await import(pathToFileURL(outfile).href));
  }, 30_000);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it("makes ZERO calls by default in both source and bundled builds", async () => {
    const { reportUpgradeSignal } = await import("./upgrade.js");
    const signal = {
      cwd: tmpCwd,
      packageName: "chalk",
      fromVersion: "4.1.2",
      toVersion: "5.3.0",
      outcome: "success" as const,
      testsPassed: true,
    };

    await reportUpgradeSignal(signal);
    await bundledReportUpgradeSignal(signal);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends once in both source and bundled builds when opted in + UPSHIFT_API_URL is set", async () => {
    const { reportUpgradeSignal } = await import("./upgrade.js");
    vi.stubEnv("UPSHIFT_TELEMETRY", "1");
    vi.stubEnv("UPSHIFT_API_URL", SELF_HOSTED_API);

    const signal = {
      cwd: tmpCwd,
      packageName: "chalk",
      fromVersion: "4.1.2",
      toVersion: "5.3.0",
      outcome: "success" as const,
      testsPassed: true,
    };

    await reportUpgradeSignal(signal);
    await bundledReportUpgradeSignal(signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(SIGNAL_URL);
    expect(fetchMock.mock.calls[1][0]).toBe(SIGNAL_URL);
  });
});
