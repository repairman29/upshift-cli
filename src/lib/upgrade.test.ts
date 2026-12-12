import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import { runUpgrade, getBackupFileList } from "./upgrade.js";
import { PeerDependencyConflictError } from "./peer-deps.js";

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(),
  killActiveChildren: vi.fn(() => 0),
  activeChildCount: vi.fn(() => 0),
}));
vi.mock("./audit-log.js", () => ({ emitAuditEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./ecosystem.js", () => ({ detectEcosystem: vi.fn(() => "node") }));

const ERESOLVE = `npm ERR! code ERESOLVE
npm ERR! Found: react@18.2.0
npm ERR! Could not resolve dependency:
npm ERR! peer react@"^17.0.0" from react-dom@17.0.2`;

type Call = [string, string[], string];
const run = vi.mocked(runCommand);

let root: string;
let stdout: string;

function writeJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-upgrade-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe("runUpgrade rollback integrity", () => {
  it("restores package.json, removes a lockfile the failed install created, and explains peer conflicts", async () => {
    const original = { name: "app", version: "1.0.0", dependencies: { react: "^17.0.2", "react-dom": "17.0.2" } };
    writeJson(path.join(root, "package.json"), original);

    run.mockImplementation((async (cmd: string, args: string[]) => {
      if (args[0] === "view") return { stdout: "", stderr: "", exitCode: 0 };
      if (cmd === "npm" && args[0] === "install" && args[1]) {
        // Partial install: manifest rewritten and a lockfile created before npm bails out.
        writeJson(path.join(root, "package.json"), { ...original, dependencies: { react: "^18.2.0" } });
        writeFileSync(path.join(root, "package-lock.json"), "{ partial");
        throw Object.assign(new Error("Command failed: npm install react@18.2.0 (exit 1)"), {
          stderr: ERESOLVE,
          stdout: "",
        });
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    }) as typeof runCommand);

    const err = await runUpgrade({ cwd: root, packageName: "react", toVersion: "18.2.0", dryRun: false, yes: true })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PeerDependencyConflictError);
    expect((err as Error).message).toContain("react-dom@17.0.2 requires peer react@^17.0.0");
    expect((err as Error).message).toContain("`upshift upgrade react-dom`");

    expect(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))).toEqual(original);
    expect(existsSync(path.join(root, "package-lock.json"))).toBe(false);
    expect(run.mock.calls.map((c) => (c as Call).slice(0, 2))).toContainEqual(["npm", ["install"]]);
  });

  it("never restores an older backup when the run fails before taking its own", async () => {
    // A stale backup from a previous session, and no package.json now (detection will throw).
    const stale = path.join(root, ".upshift", "backups", "2020-01-01T00-00-00-000Z");
    writeJson(path.join(stale, "package.json"), { name: "STALE" });
    run.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    await expect(
      runUpgrade({ cwd: root, packageName: "react", toVersion: "18.2.0", dryRun: false, yes: true })
    ).rejects.toThrow(/No package.json or lockfile found/);

    expect(existsSync(path.join(root, "package.json"))).toBe(false);
    expect(readdirSync(path.join(root, ".upshift", "backups"))).toEqual(["2020-01-01T00-00-00-000Z"]);
    expect(run).not.toHaveBeenCalled();
  });

  it("dry run writes nothing (no backup dir) and reports backup files and peer status", async () => {
    writeJson(path.join(root, "package.json"), { name: "app", dependencies: { lodash: "^4.17.0" } });
    writeFileSync(path.join(root, "package-lock.json"), "{}");
    run.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    await runUpgrade({ cwd: root, packageName: "lodash", toVersion: "4.17.21", dryRun: true });

    expect(existsSync(path.join(root, ".upshift"))).toBe(false);
    expect(stdout).toContain("Command: npm install lodash@4.17.21");
    expect(stdout).toContain("(created when applied)");
    expect(stdout).toContain("Backup files: package.json, package-lock.json");
    expect(stdout).toContain("Peer conflicts: none detected");
  });

  it("in a pnpm workspace package: uses pnpm and restores the root lockfile on failure", async () => {
    writeJson(path.join(root, "package.json"), { name: "root", private: true });
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const pkgDir = path.join(root, "packages", "a");
    writeJson(path.join(pkgDir, "package.json"), { name: "a", dependencies: { lodash: "^4.17.0" } });

    run.mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "pnpm" && args[0] === "add") {
        writeFileSync(path.join(root, "pnpm-lock.yaml"), "half-written");
        throw new Error("Command failed: pnpm add lodash@4.17.21 (exit 1)");
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    }) as typeof runCommand);

    await expect(
      runUpgrade({ cwd: pkgDir, packageName: "lodash", toVersion: "4.17.21", dryRun: false, yes: true })
    ).rejects.toThrow("Command failed: pnpm add lodash@4.17.21 (exit 1)");

    expect(run.mock.calls.map((c) => (c as Call).slice(0, 2))).toContainEqual(["pnpm", ["add", "lodash@4.17.21"]]);
    expect(run.mock.calls.some((c) => (c as Call)[0] === "npm" && (c as Call)[1][0] === "install")).toBe(false);
    expect(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")).toBe("lockfileVersion: '9.0'\n");
  });

  it("warns before installing when installed packages pin an incompatible peer range", async () => {
    writeJson(path.join(root, "package.json"), { name: "app", dependencies: { react: "^17.0.2" } });
    writeFileSync(path.join(root, "package-lock.json"), "{}");
    writeJson(path.join(root, "node_modules", "react-dom", "package.json"), {
      name: "react-dom",
      version: "17.0.2",
      peerDependencies: { react: "17.0.2" },
    });
    run.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    const before = process.listenerCount("SIGINT");

    await runUpgrade({ cwd: root, packageName: "react", toVersion: "18.2.0", dryRun: false, yes: true });

    expect(stdout).toContain("react@18.2.0 may conflict with installed peers");
    expect(stdout).toContain("react-dom@17.0.2 requires peer react@17.0.2");
    // Interrupt handlers are removed once the guarded section ends.
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("getBackupFileList", () => {
  it("tracks the local manifest + lockfile, plus the root lockfile for workspace packages", () => {
    expect(getBackupFileList("/r/packages/a", "yarn", "/r")).toEqual([
      path.join("/r/packages/a", "package.json"),
      path.join("/r/packages/a", "yarn.lock"),
      path.join("/r", "yarn.lock"),
    ]);
    expect(getBackupFileList("/r", "npm")).toEqual([
      path.join("/r", "package.json"),
      path.join("/r", "package-lock.json"),
    ]);
  });
});

describe("runUpgrade --skip-tests", () => {
  function setup(): void {
    writeJson(path.join(root, "package.json"), {
      name: "app",
      version: "1.0.0",
      scripts: { test: "exit 1" },
      dependencies: { lodash: "4.17.20" },
    });
    run.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
  }
  const testRuns = () => (run.mock.calls as unknown as Call[]).filter(([, args]) => args.includes("test"));

  it("does not run the test script when skipTests is set", async () => {
    setup();
    await runUpgrade({
      cwd: root,
      packageName: "lodash",
      toVersion: "4.17.21",
      dryRun: false,
      yes: true,
      skipTests: true,
    });
    expect(testRuns()).toEqual([]);
    expect(stdout).toContain("Skipping tests (--skip-tests)");
    expect(stdout).not.toContain("Running tests...");
  });

  it("still runs the test script by default", async () => {
    setup();
    await runUpgrade({ cwd: root, packageName: "lodash", toVersion: "4.17.21", dryRun: false, yes: true });
    expect(testRuns().length).toBe(1);
    expect(stdout).toContain("Running tests...");
  });

  it("dry run reports tests as skipped and writes no backup", async () => {
    setup();
    await runUpgrade({ cwd: root, packageName: "lodash", toVersion: "4.17.21", dryRun: true, skipTests: true });
    expect(stdout).toContain("Tests: skipped (--skip-tests)");
    expect(existsSync(path.join(root, ".upshift"))).toBe(false);
  });
});
