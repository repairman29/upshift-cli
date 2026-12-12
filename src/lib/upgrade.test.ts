import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import {
  runUpgrade,
  getBackupFileList,
  skippedMajors,
  getNewestInMajor,
  formatSkippedMajorsWarning,
  MIGRATION_GUIDES_URL,
} from "./upgrade.js";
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

describe("upgrade without --to when latest skips majors", () => {
  const ESLINT_VERSIONS = ["8.57.0", "8.57.1", "9.0.0", "9.39.5", "10.0.0-rc.1", "10.17.0"];

  function setup(): void {
    writeJson(path.join(root, "package.json"), {
      name: "app",
      version: "1.0.0",
      devDependencies: { eslint: "^8.57.1" },
    });
    run.mockImplementation((async (_cmd: string, args: string[]) => {
      if (args[0] === "view" && args[2] === "version") return { stdout: "10.17.0\n", stderr: "", exitCode: 0 };
      if (args[0] === "view" && args[2] === "versions")
        return { stdout: JSON.stringify(ESLINT_VERSIONS), stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    }) as unknown as typeof runCommand);
  }
  const versionLookups = () =>
    (run.mock.calls as unknown as Call[]).filter(([, args]) => args[0] === "view" && args[2] === "versions");

  it("warns that 9.x is skipped and suggests the newest 9.x", async () => {
    setup();
    await runUpgrade({ cwd: root, packageName: "eslint", dryRun: true });
    expect(stdout).toContain("no --to given, so eslint goes to latest (10.17.0) and skips 9.x (current: 8.57.1)");
    expect(stdout).toContain("upshift upgrade eslint --to 9.39.5");
    expect(stdout).toContain("upshift migrate eslint --list");
    expect(existsSync(path.join(root, ".upshift"))).toBe(false);
  });

  it("stays quiet when --to is given", async () => {
    setup();
    await runUpgrade({ cwd: root, packageName: "eslint", toVersion: "9.39.5", dryRun: true });
    expect(stdout).not.toContain("skips 9.x");
    expect(versionLookups()).toEqual([]);
  });

  it("stays quiet for a single-major jump", async () => {
    writeJson(path.join(root, "package.json"), { name: "app", version: "1.0.0", dependencies: { react: "18.3.1" } });
    run.mockImplementation((async (_cmd: string, args: string[]) =>
      args[0] === "view" && args[2] === "version"
        ? { stdout: "19.3.1", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 }) as unknown as typeof runCommand);
    await runUpgrade({ cwd: root, packageName: "react", dryRun: true });
    expect(stdout).not.toContain("Warning: no --to given");
    expect(versionLookups()).toEqual([]);
  });

  it("major dry-run tip points at real guides, not the missing docs/upgrade-what-to-test.md", async () => {
    setup();
    await runUpgrade({ cwd: root, packageName: "eslint", toVersion: "9.39.5", dryRun: true });
    expect(stdout).not.toContain("upgrade-what-to-test");
    expect(stdout).toContain(MIGRATION_GUIDES_URL);
    expect(MIGRATION_GUIDES_URL).toMatch(
      /^https:\/\/github\.com\/repairman29\/upshift-cli\/tree\/main\/docs\/migrations$/
    );
    expect(existsSync(path.join(process.cwd(), "docs", "migrations", "README.md"))).toBe(true);
  });
});

describe("skippedMajors / getNewestInMajor / formatSkippedMajorsWarning", () => {
  it("lists majors strictly between current and target", () => {
    expect(skippedMajors("8.57.1", "10.17.0")).toEqual([9]);
    expect(skippedMajors("^3.0.0", "6.1.0")).toEqual([4, 5]);
    expect(skippedMajors("18.3.1", "19.3.1")).toEqual([]);
    expect(skippedMajors("1.2.3", "1.9.0")).toEqual([]);
    expect(skippedMajors("not-a-version", "2.0.0")).toEqual([]);
  });

  it("picks the newest stable release in a major and tolerates registry errors", async () => {
    run.mockResolvedValueOnce({
      stdout: JSON.stringify(["9.0.0", "9.39.5", "9.40.0-beta.1", "10.0.0"]),
      stderr: "",
      exitCode: 0,
    });
    expect(await getNewestInMajor("eslint", 9, root)).toBe("9.39.5");
    run.mockResolvedValueOnce({ stdout: '"1.0.0"', stderr: "", exitCode: 0 });
    expect(await getNewestInMajor("solo", 1, root)).toBe("1.0.0");
    run.mockRejectedValueOnce(new Error("offline"));
    expect(await getNewestInMajor("eslint", 9, root)).toBeNull();
  });

  it("falls back to generic advice when the next-major version is unknown", () => {
    expect(formatSkippedMajorsWarning("x", "1.0.0", "4.0.0", [2, 3], null)[1]).toContain("exact 2.x version");
  });
});
