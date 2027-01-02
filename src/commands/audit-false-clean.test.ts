/**
 * A vulnerability audit that errors, fails, times out or prints something unreadable is not a clean
 * audit. `scan`, `radar`, `badge` and `audit` used to read those cases as zero vulnerabilities, so a
 * project with known critical advisories could score 100/100, grade A.
 *
 * The payloads below are what npm 10, pnpm 10 and yarn 1 really print in each case.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { auditCommand } from "./audit.js";
import { badgeCommand } from "./badge.js";
import { radarCommand } from "./radar.js";
import { scanCommand } from "./scan.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";

// The real runCommand by default (the timeout test spawns a real process); the other tests replace it.
vi.mock("../lib/exec.js", async (orig) => {
  const actual = await orig<typeof import("../lib/exec.js")>();
  return { ...actual, runCommand: vi.fn(actual.runCommand) };
});
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

type Result = { stdout: string; stderr: string; exitCode: number };
type Json = Record<string, unknown>;

const run = vi.mocked(runCommand);
const realRun = run.getMockImplementation()!;
let dir: string;
let out: string;

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

/** Nothing is outdated, and the audit command behaves as given. */
function audit(behaviour: Partial<Result> | Error, lockfile = "package-lock.json") {
  writeFileSync(path.join(dir, lockfile), lockfile === "package-lock.json" ? '{"lockfileVersion":3}' : "");
  run.mockImplementation(async (_cmd, args) => {
    if (args[0] !== "audit") return { stdout: "", stderr: "", exitCode: 0 };
    if (behaviour instanceof Error) throw behaviour;
    return { stdout: "", stderr: "", exitCode: 1, ...behaviour };
  });
}

async function cli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, ...args: string[]): Promise<number> {
  out = "";
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(["node", "upshift", ...args, "--cwd", dir]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  } finally {
    process.exitCode = undefined;
  }
}

/** The first JSON document on stdout (process.exit is mocked, so a later write may follow it). */
const json = () => JSON.parse(out.split(/\n(?=\{)/)[0]) as Json;

beforeEach(() => {
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-audit-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { minimist: "1.2.0" } }));
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out += String(c);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (out += a.join(" ") + "\n"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  run.mockImplementation(realRun);
  rmSync(dir, { recursive: true, force: true });
});

const ENOLOCK = JSON.stringify({
  error: {
    code: "ENOLOCK",
    summary: "This command requires an existing lockfile.",
    detail: "Try creating one first with: npm i --package-lock-only",
  },
});
/** A registry with no audit endpoint. npm puts no `error` key in this one. */
const HTTP_404 = JSON.stringify({
  message: "404 Not Found - POST https://registry.example/-/npm/v1/security/audits/quick",
  method: "POST",
  uri: "https://registry.example/-/npm/v1/security/audits/quick",
  statusCode: 404,
});
const REFUSED = JSON.stringify({
  message: "request to https://registry.example/-/npm/v1/security/audits/quick failed, reason: connect ECONNREFUSED",
  error: { summary: "", detail: "" },
});

const FAILURES: Array<[string, Partial<Result> | Error, string?]> = [
  ["npm: no lockfile (ENOLOCK)", { stdout: ENOLOCK }],
  ["npm: registry has no audit endpoint (404 body, no `error` key)", { stdout: HTTP_404 }],
  ["npm: audit endpoint refused the connection", { stdout: REFUSED }],
  ["npm: empty output", { stdout: "" }],
  ["npm: output that is not JSON", { stdout: "<html>502 Bad Gateway</html>" }],
  ["npm: JSON that is not an audit report", { stdout: "{}", exitCode: 0 }],
  ["npm: the audit process crashed", new Error("Command failed: npm audit --json (killed by SIGKILL)")],
  [
    "pnpm: audit endpoint error",
    { stdout: JSON.stringify({ error: { code: "ERR_PNPM_AUDIT_BAD_RESPONSE", message: "responded with 500" } }) },
    "pnpm-lock.yaml",
  ],
  ["yarn: error event", { stdout: '{"type":"error","data":"An unexpected error occurred: 500"}' }, "yarn.lock"],
];

describe.each(FAILURES)("failed audit, %s", (_name, behaviour, lockfile) => {
  beforeEach(() => audit(behaviour, lockfile));

  it("scan --json reports an unknown audit, not an empty vulnerability list", async () => {
    expect(await cli(scanCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({ status: "ok", vulnerabilities: null, auditStatus: "unknown" });
    expect(json().auditError).toMatchObject({ code: expect.stringMatching(/^AUDIT_/), message: expect.any(String) });
  });

  it("scan says the vulnerabilities are unknown, not `none`", async () => {
    expect(await cli(scanCommand())).toBe(0);
    expect(out).toMatch(/Vulnerabilities: unknown/);
    expect(out).not.toMatch(/Vulnerabilities: none|No vulnerability details found/);
  });

  it("radar --json gives no grade and no zero counts", async () => {
    expect(await cli(radarCommand(), "--json")).toBe(1);
    expect(json()).toMatchObject({
      score: null,
      grade: "unknown",
      vulnCount: null,
      criticalCount: null,
      auditStatus: "unknown",
    });
  });

  it("radar and badge never print a grade A", async () => {
    await cli(radarCommand());
    expect(out).toMatch(/unknown/);
    expect(out).not.toMatch(/100\/100|Grade: A|No issues detected|0 vulnerabilities/);

    await cli(badgeCommand());
    expect(out).toMatch(/dependencies-unknown-lightgrey/);
    expect(out).not.toMatch(/brightgreen|Grade: A/);
  });
});

describe("upshift audit", () => {
  it.each(FAILURES.filter(([name]) => name.startsWith("npm")))("%s: exits 1 with an error document", async (_n, b) => {
    audit(b);
    expect(await cli(auditCommand(), "--json")).toBe(1);
    expect(json().error).toMatchObject({ code: expect.stringMatching(/^AUDIT_/) });
  });
});

describe.skipIf(process.platform === "win32")("an audit that hangs", () => {
  it("is stopped at UPSHIFT_AUDIT_TIMEOUT_MS and reported as a timeout", async () => {
    // A real process: `npm audit` never answers, every other npm command succeeds with no output.
    writeFileSync(path.join(dir, "npm"), '#!/bin/sh\nif [ "$1" = audit ]; then exec sleep 30; fi\n');
    chmodSync(path.join(dir, "npm"), 0o755);
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("UPSHIFT_AUDIT_TIMEOUT_MS", "300");

    expect(await cli(scanCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({
      vulnerabilities: null,
      auditStatus: "unknown",
      auditError: { code: "AUDIT_TIMEOUT" },
    });
  }, 5000);
});

describe("audits that do work", () => {
  const report = (critical: number) => ({
    auditReportVersion: 2,
    vulnerabilities: critical ? { minimist: { name: "minimist", severity: "critical", via: [] } } : {},
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical, total: critical } },
  });

  it("a clean audit still scores 100/A", async () => {
    audit({ stdout: JSON.stringify(report(0)), exitCode: 0 });
    expect(await cli(radarCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({ score: 100, grade: "A", vulnCount: 0, criticalCount: 0 });
  });

  it("scan and radar say so with auditStatus: ok", async () => {
    audit({ stdout: JSON.stringify(report(0)), exitCode: 0 });
    for (const cmd of [scanCommand(), radarCommand()]) {
      expect(await cli(cmd, "--json")).toBe(0);
      expect(json()).toMatchObject({ auditStatus: "ok" });
      expect(json()).not.toHaveProperty("auditError");
    }
  });

  it("exit 1 with findings is a successful audit, and the findings count", async () => {
    audit({ stdout: JSON.stringify(report(1)), exitCode: 1 });
    expect(await cli(radarCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({ score: 85, vulnCount: 1, criticalCount: 1 });
  });

  it("yarn's severity bitmask exit code (28 = moderate + high + critical) is not a failure", async () => {
    audit({ stdout: "" }, "yarn.lock");
    run.mockImplementation(async (_cmd, args, _cwd, allowed = [0]) => {
      if (args[0] !== "audit") return { stdout: "", stderr: "", exitCode: 0 };
      if (!allowed.includes(28)) throw new Error("Command failed: yarn audit --json (exit 28)");
      const summary = { type: "auditSummary", data: { vulnerabilities: { moderate: 3, high: 3, critical: 2 } } };
      return { stdout: JSON.stringify(summary), stderr: "", exitCode: 28 };
    });
    expect(await cli(radarCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({ vulnCount: 8, criticalCount: 2, auditStatus: "ok" });
  });

  it("npm in offline mode skips the audit but prints a clean report: unknown, not clean", async () => {
    audit({ stdout: JSON.stringify(report(0)), exitCode: 0 });
    writeFileSync(path.join(dir, ".npmrc"), "offline=true\n");
    expect(await cli(scanCommand(), "--json")).toBe(0);
    expect(json()).toMatchObject({ vulnerabilities: null, auditError: { code: "AUDIT_OFFLINE" } });
  });
});
