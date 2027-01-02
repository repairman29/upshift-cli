/**
 * Exit-code contract (v0.6.0), as documented in README "Unattended upgrades" and `upgrade --help`:
 *
 *   0  success: every planned upgrade landed, nothing to do, everything excluded, or a dry run
 *   1  an upgrade failed, tests failed, the run was refused (no TTY and no --yes), the outdated
 *      check failed, or the flags were invalid
 *
 * and for `--json` commands: a failure still exits non-zero with exactly one `{"error":{...}}`
 * document on stdout. CI workflows (`upshift upgrade --all-minor --yes` in a scheduled job) rely on
 * these codes, so they are pinned here through the real commands with a mocked package manager.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { upgradeCommand } from "./upgrade.js";
import { scanCommand } from "./scan.js";
import { debtCommand } from "./debt.js";
import { planCommand } from "./plan.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";
import { stubRegistry } from "../lib/registry-fixtures.js";
import { batchExitCode, type BatchReport } from "../lib/batch-upgrade.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});
vi.mock("../lib/explain.js", async (orig) => ({
  ...(await orig<typeof import("../lib/explain.js")>()),
  assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })),
}));

const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let err: string;
let ttyDescriptor: PropertyDescriptor | undefined;

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

async function cli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, args: string[]): Promise<number> {
  out = "";
  err = "";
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

const OUTDATED = {
  "web-push": { current: "3.6.0", wanted: "3.6.7", latest: "3.6.7", type: "dependencies" },
  next: { current: "16.1.0", wanted: "16.1.0", latest: "16.5.1", type: "dependencies" },
  eslint: { current: "9.10.0", wanted: "9.39.0", latest: "9.39.0", type: "devDependencies" },
};

type Behaviour = {
  outdated?: Record<string, unknown> | "fail";
  /** Package names whose `npm install name@version` fails. */
  failInstall?: string[];
  testsFail?: boolean;
};

function project(b: Behaviour = {}, config?: unknown, withTests = false) {
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "app",
      ...(withTests ? { scripts: { test: "vitest run" } } : {}),
      dependencies: { "web-push": "^3.6.0", next: "16.1.0" },
      devDependencies: { eslint: "^9.10.0" },
    })
  );
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  if (config) writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(config));
  run.mockImplementation(async (_cmd, args) => {
    if (args[0] === "outdated") {
      if (b.outdated === "fail")
        return { stdout: "", stderr: "npm ERR! code E401\nnpm ERR! Unable to authenticate", exitCode: 1 };
      return { stdout: JSON.stringify(b.outdated ?? OUTDATED), stderr: "", exitCode: 1 };
    }
    if (args[0] === "audit") return { stdout: "", stderr: "", exitCode: 0 };
    if (args[0] === "install" && args[1]) {
      const name = args[1].slice(0, args[1].lastIndexOf("@"));
      if (b.failInstall?.includes(name)) throw new Error(`npm ERR! ETARGET ${args[1]}`);
    }
    if (args[0] === "test" || (args[0] === "run" && args[1] === "test")) {
      if (b.testsFail) throw new Error("1 test failed");
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  stubRegistry({ eslint: "9.39.0", next: "16.5.1", "web-push": "3.6.7" });
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-exit-"));
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err += a.join(" ") + "\n";
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
  // Scheduled CI jobs have no terminal.
  ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  rmSync(dir, { recursive: true, force: true });
});

describe("batchExitCode", () => {
  const report = (over: Partial<BatchReport>): BatchReport =>
    ({ planned: [], upgraded: [], failed: [], tests: "skipped", rolledBack: false, ...over }) as BatchReport;
  it("is 0 only when nothing failed", () => {
    expect(batchExitCode(report({}))).toBe(0);
    expect(batchExitCode(report({ tests: "passed" }))).toBe(0);
    expect(batchExitCode(report({ tests: "failed" }))).toBe(1);
    expect(
      batchExitCode(
        report({ failed: [{ name: "a", from: "1.0.0", to: "1.1.0", stage: "install", reason: "x" }] as never })
      )
    ).toBe(1);
  });
});

describe("upgrade (batch) exit codes", () => {
  it("0: every planned upgrade landed", async () => {
    project();
    expect(await cli(upgradeCommand(), ["--all-minor", "--yes", "--skip-tests"])).toBe(0);
  });

  it("0: nothing outdated", async () => {
    project({ outdated: {} });
    expect(await cli(upgradeCommand(), ["--all", "--yes"])).toBe(0);
  });

  it("0: everything excluded (by config and --exclude together)", async () => {
    project({}, { exclude: ["eslint"] });
    expect(await cli(upgradeCommand(), ["--all", "--yes", "--exclude", "web-push,next"])).toBe(0);
    expect(run.mock.calls.some(([, a]) => a[0] === "install")).toBe(false);
  });

  it("0: --dry-run never installs, even without --yes or a terminal", async () => {
    project();
    expect(await cli(upgradeCommand(), ["--all", "--dry-run"])).toBe(0);
    expect(run.mock.calls.some(([, a]) => a[0] === "install")).toBe(false);
  });

  it("1: refused without --yes when there is no terminal (never a silent green run)", async () => {
    project();
    expect(await cli(upgradeCommand(), ["--all-minor"])).toBe(1);
    expect(err).toMatch(/Refusing to apply .* --yes/);
    expect(run.mock.calls.some(([, a]) => a[0] === "install")).toBe(false);
  });

  it("1 with --isolate when one install fails; the others still land and the report says which", async () => {
    project({ failInstall: ["next"] });
    const reportPath = path.join(dir, "report.json");
    expect(await cli(upgradeCommand(), ["--all", "--isolate", "--yes", "--skip-tests", "--report", reportPath])).toBe(
      1
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    expect(report.failed.map((f: { name: string }) => f.name)).toEqual(["next"]);
    expect(report.upgraded.map((u: { name: string }) => u.name).sort()).toEqual(["eslint", "web-push"]);
  });

  it("1 when the tests fail after the batch (and the report is still written)", async () => {
    project({ testsFail: true }, undefined, true);
    const reportPath = path.join(dir, "report.json");
    expect(await cli(upgradeCommand(), ["--all-minor", "--yes", "--report", reportPath])).toBe(1);
    expect(existsSync(reportPath)).toBe(true);
    expect(JSON.parse(readFileSync(reportPath, "utf8")).tests).toBe("failed");
  });

  it("1 when the outdated check itself fails", async () => {
    project({ outdated: "fail" });
    expect(await cli(upgradeCommand(), ["--all-minor", "--yes"])).toBe(1);
  });

  it("1 for invalid flag combinations, before anything runs", async () => {
    project();
    expect(await cli(upgradeCommand(), ["next", "--all"])).toBe(1);
    expect(await cli(upgradeCommand(), ["next", "--exclude", "eslint"])).toBe(1);
    expect(await cli(upgradeCommand(), ["next", "--isolate"])).toBe(1);
    expect(await cli(upgradeCommand(), [])).toBe(1);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("scan / debt / plan exit codes", () => {
  it("scan: 0 with outdated packages (outdated is not a failure), 0 with everything excluded", async () => {
    project();
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    expect(JSON.parse(out).outdated).toHaveLength(3);
    expect(await cli(scanCommand(), ["--json", "--exclude", "*"])).toBe(0);
    expect(JSON.parse(out).outdated).toEqual([]);
  });

  it("scan --json: 1 with a single JSON error document when the outdated check fails", async () => {
    project({ outdated: "fail" });
    expect(await cli(scanCommand(), ["--json"])).toBe(1);
    const doc = JSON.parse(out.split(/\n(?=\{)/)[0]);
    expect(doc.error.code).toBe("OUTDATED_FAILED");
  });

  it("debt: 0 with debt, 1 (not 'no debt') when the scan fails", async () => {
    project();
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    expect(JSON.parse(out).totalPackages).toBe(3);
    project({ outdated: "fail" });
    expect(await cli(debtCommand(), ["--json"])).toBe(1);
    expect(JSON.parse(out.split(/\n(?=\{)/)[0]).error.code).toBe("OUTDATED_FAILED");
  });

  it("plan: 0 normally and with everything excluded; 1 for an unknown --mode", async () => {
    project();
    expect(await cli(planCommand(), ["--json"])).toBe(0);
    expect(await cli(planCommand(), ["--json", "--exclude", "*"])).toBe(0);
    expect(await cli(planCommand(), ["--mode", "majors"])).toBe(1);
    expect(err).toMatch(/Invalid --mode/);
  });
});
