/**
 * `upshift upgrade --all-*` inside a workspace package: the package manager and the lockfile live at
 * the workspace root, so the batch must use that package manager and restore the ROOT lockfile when
 * tests fail. Exercised with Bun (which also has no `outdated --json`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runBatchUpgrade } from "./batch-upgrade.js";
import { runCommand } from "./exec.js";
import { clearConfigCache } from "./config.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const run = vi.mocked(runCommand);
let root: string;
let pkgDir: string;
const initialPkg = { name: "a", scripts: { test: "vitest run" }, dependencies: { ms: "2.0.0" } };

const readRootLock = () => readFileSync(path.join(root, "bun.lock"), "utf8");
const readPkg = () => JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-batch-ws-"));
  pkgDir = path.join(root, "packages", "a");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] })
  );
  writeFileSync(path.join(root, "bun.lock"), "ORIGINAL ROOT LOCK");
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(initialPkg));

  run.mockImplementation(async (cmd, args) => {
    if (cmd !== "bun") throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    if (args[0] === "outdated") {
      return {
        stdout: "| Package | Current | Update | Latest |\n|---|---|---|---|\n| ms | 2.0.0 | 2.0.0 | 2.1.3 |\n",
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "add") {
      // Bun rewrites the package's manifest and the workspace-root lockfile.
      writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ ...initialPkg, dependencies: { ms: "2.1.3" } })
      );
      writeFileSync(path.join(root, "bun.lock"), "UPGRADED ROOT LOCK");
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "run" && args[1] === "test") throw new Error("tests failed");
    return { stdout: "", stderr: "", exitCode: 0 };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("runBatchUpgrade in a Bun workspace package", () => {
  it("uses bun (from the root lockfile) with the declaration-preserving flags", async () => {
    const report = await runBatchUpgrade({ cwd: pkgDir, mode: "minor", yes: true, skipTests: true });
    expect(report.ecosystem).toBe("bun");
    expect(report.upgraded.map((u) => `${u.name}@${u.to}`)).toEqual(["ms@2.1.3"]);
    expect(run).toHaveBeenCalledWith("bun", ["add", "ms@2.1.3", "--exact"], pkgDir);
  });

  it("a failing test run restores the workspace-root lockfile, not just the package's files", async () => {
    const report = await runBatchUpgrade({ cwd: pkgDir, mode: "minor", yes: true });
    expect(report.tests).toBe("failed");
    expect(report.rolledBack).toBe(true);
    expect(readPkg()).toEqual(initialPkg);
    expect(readRootLock()).toBe("ORIGINAL ROOT LOCK");
    expect(run).toHaveBeenCalledWith("bun", ["run", "test"], pkgDir);
  });

  it("--isolate reverts the failing package including the root lockfile", async () => {
    const report = await runBatchUpgrade({ cwd: pkgDir, mode: "minor", yes: true, isolate: true });
    expect(report.failed.map((f) => [f.name, f.stage])).toEqual([["ms", "test"]]);
    expect(readPkg()).toEqual(initialPkg);
    expect(readRootLock()).toBe("ORIGINAL ROOT LOCK");
  });
});
