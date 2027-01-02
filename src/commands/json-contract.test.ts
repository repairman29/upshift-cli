/**
 * `--json` contract: stdout carries exactly one parseable JSON document, with a stable schema in
 * empty / not-applicable cases and `{ error: { code, message } }` on failure.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "fs";
import os from "os";
import path from "path";
import { runScanData, runScanForSuggest } from "../lib/scan.js";
import { getOutdatedPackages } from "../lib/package-manager.js";
import { runWorkspacesScan, runWorkspacesScore, buildWorkspacesReport, workspacesCommand } from "./workspaces.js";
import { debtCommand } from "./debt.js";
import { licenseCommand } from "./license.js";
import { radarCommand } from "./radar.js";
import { sbomCommand } from "./sbom.js";
import { toJsonError } from "../lib/json-output.js";

vi.mock("../lib/scan.js", () => ({ runScanForSuggest: vi.fn(), runScanData: vi.fn() }));
vi.mock("../lib/package-manager.js", async (orig) => ({
  ...(await orig<typeof import("../lib/package-manager.js")>()),
  getOutdatedPackages: vi.fn().mockResolvedValue([]),
}));

let dir: string;
let out: string;
let err: string;

function writeJson(rel: string, data: unknown): void {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

/** Parse stdout as exactly one JSON document (fails on any extra human text). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions inspect arbitrary report shapes
function json(): any {
  expect(out.trim().length).toBeGreaterThan(0);
  return JSON.parse(out);
}

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

async function runCli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, args: string[]): Promise<number> {
  try {
    process.exitCode = undefined;
    await cmd.parseAsync(["node", "upshift", ...args]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  } finally {
    process.exitCode = undefined;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-json-"));
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    err += String(c);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err += a.join(" ") + "\n";
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("json-output", () => {
  it("normalises errors and keeps string codes from the error object", () => {
    expect(toJsonError(new Error("boom"))).toEqual({ error: { code: "ERROR", message: "boom" } });
    expect(toJsonError("plain", "X")).toEqual({ error: { code: "X", message: "plain" } });
    expect(toJsonError(Object.assign(new Error("p"), { code: "PEER_DEP_CONFLICT" }))).toEqual({
      error: { code: "PEER_DEP_CONFLICT", message: "p" },
    });
    expect(toJsonError(Object.assign(new Error("n"), { code: 1 }), "Y").error.code).toBe("Y");
    expect(toJsonError(undefined).error.message).toBe("Unknown error");
  });
});

describe("workspaces --json", () => {
  it("emits the same schema for a single package as for a monorepo (previously: no output)", async () => {
    writeJson("package.json", { name: "single" });
    await runWorkspacesScan(dir, true);
    expect(json()).toEqual({
      monorepo: { type: "none", root: dir, workspaceCount: 0, invalidWorkspaces: [] },
      workspaces: [],
      outdated: [],
      sharedDependencies: [],
    });
  });

  it("reports shared deps with unique versions and conflict flags", async () => {
    writeJson("package.json", { name: "root", workspaces: ["packages/*"] });
    writeJson("packages/a/package.json", { name: "a", dependencies: { lodash: "^4.0.0", zod: "^3.0.0" } });
    writeJson("packages/b/package.json", { name: "b", dependencies: { lodash: "^3.0.0", zod: "^3.0.0" } });
    writeJson("packages/c/package.json", { name: "c", dependencies: { lodash: "^4.0.0" } });
    vi.mocked(getOutdatedPackages).mockResolvedValueOnce([
      { name: "lodash", current: "4.0.0", wanted: "4.17.21", latest: "4.17.21" },
    ]);

    await runWorkspacesScan(dir, true);
    const report = json();
    expect(report.monorepo).toEqual({ type: "npm-workspaces", root: dir, workspaceCount: 3, invalidWorkspaces: [] });
    expect(report.outdated).toHaveLength(1);
    expect(report.sharedDependencies).toEqual([
      {
        name: "lodash",
        version: "^4.0.0, ^3.0.0",
        versions: ["^4.0.0", "^3.0.0"],
        usedIn: ["a", "b", "c"],
        hasConflict: true,
      },
      { name: "zod", version: "^3.0.0", versions: ["^3.0.0"], usedIn: ["a", "b"], hasConflict: false },
    ]);
  });

  it("resolves the monorepo when run from inside a workspace package", async () => {
    writeJson("package.json", { name: "root", workspaces: ["packages/*"] });
    writeJson("packages/a/package.json", { name: "a" });
    await runWorkspacesScan(path.join(dir, "packages", "a"), true);
    expect(json().monorepo).toMatchObject({ type: "npm-workspaces", root: dir, workspaceCount: 1 });
  });

  it("emits a JSON error (exit 1) for an invalid root package.json", async () => {
    writeFileSync(path.join(dir, "package.json"), "{ broken");
    const code = await runCli(workspacesCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(1);
    expect(json().error).toMatchObject({ code: "INVALID_MONOREPO_CONFIG" });
    expect(json().error.message).toMatch(/invalid JSON/);
  });

  it("buildWorkspacesReport always includes invalidWorkspaces", () => {
    const report = buildWorkspacesReport(
      { type: "npm-workspaces", root: "/r", workspaces: [], invalidWorkspaces: [{ path: "/r/x", reason: "bad" }] },
      []
    );
    expect(report.monorepo.invalidWorkspaces).toEqual([{ path: "/r/x", reason: "bad" }]);
  });
});

describe("workspaces --score --json", () => {
  it("honours --json (previously ignored) and counts vulnerabilities from audit counts", async () => {
    writeJson("package.json", { name: "root", workspaces: ["packages/*"] });
    writeJson("packages/a/package.json", { name: "a" });
    writeJson("packages/b/package.json", { name: "b" });
    writeJson("packages/c/package.json", { name: "c" });
    vi.mocked(runScanForSuggest)
      .mockResolvedValueOnce({
        packageManager: "npm",
        outdated: [],
        vulnerabilities: { counts: { critical: 1, high: 1, total: 2 }, items: [] },
      })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("audit exploded"));

    const code = await runCli(workspacesCommand(), ["--score", "--json", "--cwd", dir]);
    expect(code).toBe(0);
    const report = json();
    expect(report.monorepo).toEqual({ type: "npm-workspaces", root: dir, workspaceCount: 3 });
    expect(report.workspaces.map((w: { status: string }) => w.status)).toEqual(["scored", "skipped", "error"]);
    expect(report.workspaces[0].score).toMatchObject({ score: 80, vulnCount: 2, criticalCount: 1 });
    expect(report.workspaces[2].error).toBe("audit exploded");
    expect(report.average).toEqual({ score: 80, grade: "B", scoredCount: 1 });
  });

  it("leaves a workspace whose audit did not finish out of the average (regression: it scored 100/A)", async () => {
    writeJson("package.json", { name: "root", workspaces: ["packages/*"] });
    writeJson("packages/a/package.json", { name: "a" });
    writeJson("packages/b/package.json", { name: "b" });
    vi.mocked(runScanForSuggest)
      .mockResolvedValueOnce({
        packageManager: "npm",
        outdated: [],
        vulnerabilities: null,
        auditError: { code: "AUDIT_TIMEOUT", message: "npm audit did not finish within 120s" },
      })
      .mockResolvedValueOnce({
        packageManager: "npm",
        outdated: [],
        vulnerabilities: { counts: { critical: 2, total: 2 }, items: [] },
      });

    expect(await runCli(workspacesCommand(), ["--score", "--json", "--cwd", dir])).toBe(0);
    const report = json();
    expect(report.workspaces[0]).toMatchObject({
      status: "unknown",
      score: { score: null, grade: "unknown" },
      error: "npm audit did not finish within 120s",
    });
    expect(report.average).toEqual({ score: 70, grade: "C", scoredCount: 1 });
  });

  it("emits an empty report for a single package", async () => {
    writeJson("package.json", { name: "single" });
    await runWorkspacesScore(dir, true);
    expect(json()).toEqual({
      monorepo: { type: "none", root: dir, workspaceCount: 0 },
      workspaces: [],
      average: null,
    });
  });
});

describe("radar --json", () => {
  it("counts npm vulnerabilities once (previously ignored entirely)", async () => {
    vi.mocked(runScanForSuggest).mockResolvedValueOnce({
      packageManager: "npm",
      outdated: [],
      vulnerabilities: { counts: { low: 1, critical: 1, total: 2 }, items: [] },
    });
    const code = await runCli(radarCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(0);
    expect(json()).toMatchObject({ score: 80, grade: "B", vulnCount: 2, criticalCount: 1 });
  });

  it.each([
    ["AUDIT_FAILED", 1],
    ["AUDIT_UNSUPPORTED", 0], // Bun and Yarn 2+: no audit to run, so nothing failed
  ] as const)("audit unknown (%s): no score, exit %i, and the reason", async (code, exit) => {
    const auditError = { code, message: "why" };
    vi.mocked(runScanForSuggest).mockResolvedValueOnce({
      packageManager: "npm",
      outdated: [],
      vulnerabilities: null,
      auditError,
    });
    expect(await runCli(radarCommand(), ["--json", "--cwd", dir])).toBe(exit);
    expect(json()).toMatchObject({ score: null, grade: "unknown", auditStatus: "unknown", auditError });
  });

  it("emits a JSON error when dependencies cannot be read", async () => {
    vi.mocked(runScanForSuggest).mockResolvedValueOnce(null);
    const code = await runCli(radarCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(1);
    // process.exit is mocked to throw, so the catch path may append; the first document is the contract.
    const first = JSON.parse(out.split(/\n(?=\{)/)[0]);
    expect(first.error.code).toBe("NO_DEPENDENCY_DATA");
  });
});

describe("debt --json", () => {
  it("emits the full schema with zeros when nothing is outdated (previously: human text)", async () => {
    vi.mocked(runScanData).mockResolvedValueOnce({ packageManager: "npm", outdated: [], vulnerabilities: null });
    const code = await runCli(debtCommand(), ["--json", "--cwd", dir, "--hourly-rate", "-5"]);
    expect(code).toBe(0);
    expect(json()).toEqual({
      totalPackages: 0,
      totalHours: 0,
      totalCostUsd: 0,
      hourlyRate: 150,
      breakdown: { major: 0, minor: 0, patch: 0 },
      entries: [],
    });
  });

  it("reports a failed scan as a JSON error, not as zero debt", async () => {
    vi.mocked(runScanData).mockRejectedValueOnce(
      Object.assign(new Error("yarn outdated failed: no error output"), { code: "OUTDATED_FAILED" })
    );
    const code = await runCli(debtCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(1);
    const first = JSON.parse(out.split(/\n(?=\{)/)[0]);
    expect(first.error.code).toBe("OUTDATED_FAILED");
    expect(first.error.message).toContain("yarn outdated failed");
    expect(first.totalPackages).toBeUndefined();
  });
});

describe("license --json", () => {
  it("keeps stdout pure JSON when --output is also given", async () => {
    writeJson("package.json", { name: "app", dependencies: { a: "1.0.0" } });
    writeJson("node_modules/a/package.json", { name: "a", version: "1.0.0", license: "MIT" });
    const outFile = path.join(dir, "licenses.json");
    const code = await runCli(licenseCommand(), ["--json", "--cwd", dir, "--output", outFile]);
    expect(code).toBe(0);
    expect(json()).toMatchObject({ scanned: 1, violations: 0 });
    expect(existsSync(outFile)).toBe(true);
    expect(err).toContain("License report written");
  });

  it("emits a JSON error when package.json is missing", async () => {
    const code = await runCli(licenseCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(1);
    expect(JSON.parse(out.split(/\n(?=\{)/)[0]).error.code).toBe("NO_PACKAGE_JSON");
  });
});

describe("sbom --json", () => {
  it("emits a JSON error when package.json is missing", async () => {
    const code = await runCli(sbomCommand(), ["--json", "--cwd", dir]);
    expect(code).toBe(1);
    expect(JSON.parse(out.split(/\n(?=\{)/)[0]).error.code).toBe("NO_PACKAGE_JSON");
  });

  it("emits a JSON error for an unsupported format", async () => {
    writeJson("package.json", { name: "app" });
    const code = await runCli(sbomCommand(), ["--json", "--cwd", dir, "--format", "xml"]);
    expect(code).toBe(1);
    expect(json().error.code).toBe("UNSUPPORTED_FORMAT");
  });
});
