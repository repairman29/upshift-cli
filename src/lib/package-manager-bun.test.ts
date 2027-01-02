/**
 * Bun support and workspace-aware package-manager detection: every command that installs,
 * tests, scans or backs up must agree on which package manager (and which lockfile) governs `cwd`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import {
  BUN_AUDIT_UNSUPPORTED,
  detectPackageManager,
  getAddArgs,
  getAddCommand,
  getInstallCommand,
  getLockfileName,
  getLockfileNames,
  getOutdatedPackages,
  lockfileManagersIn,
  parseBunOutdated,
  readPackageManagerField,
  reinstallDependencies,
  resolvePackageManager,
  runAudit,
  runAuditFix,
  runTests,
} from "./package-manager.js";
import { detectMonorepo, findLockfileRoot } from "./monorepo.js";
import { getBackupFileList } from "./upgrade.js";
import { RESTORABLE_BASENAMES } from "./backup.js";
import { detectEcosystem } from "./ecosystem.js";
import { clearConfigCache } from "./config.js";
import { runCommand } from "./exec.js";
import { getOutdatedDependencies, runScanForSuggest } from "./scan.js";

vi.mock("./exec.js", () => ({
  runCommand: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));

const run = vi.mocked(runCommand);
let dir: string;

function write(rel: string, content: unknown = ""): void {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-bun-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("detectPackageManager: Bun", () => {
  it("detects the text lockfile bun.lock (Bun ≥1.2)", () => {
    write("package.json", { name: "x" });
    write("bun.lock", "{}");
    expect(detectPackageManager(dir)).toBe("bun");
  });

  it("detects the legacy binary lockfile bun.lockb", () => {
    write("package.json", { name: "x" });
    write("bun.lockb", "\0");
    expect(detectPackageManager(dir)).toBe("bun");
  });

  it("prefers bun over a leftover package-lock.json (bun migrates and keeps it)", () => {
    write("package.json", { name: "x" });
    write("bun.lock", "{}");
    write("package-lock.json", "{}");
    expect(detectPackageManager(dir)).toBe("bun");
  });

  it("keeps the established order pnpm > yarn > bun > npm without a packageManager field", () => {
    write("package.json", { name: "x" });
    write("bun.lock", "{}");
    write("yarn.lock", "");
    expect(detectPackageManager(dir)).toBe("yarn");
    write("pnpm-lock.yaml", "");
    expect(detectPackageManager(dir)).toBe("pnpm");
    expect(lockfileManagersIn(dir)).toEqual(["pnpm", "yarn", "bun"]);
  });

  it("uses the packageManager field to break a tie between lockfiles", () => {
    write("package.json", { name: "x", packageManager: "bun@1.2.4" });
    write("bun.lock", "{}");
    write("yarn.lock", "");
    expect(detectPackageManager(dir)).toBe("bun");
  });

  it("ignores a packageManager field that names a tool with no lockfile present", () => {
    write("package.json", { name: "x", packageManager: "yarn@4.1.0" });
    write("pnpm-lock.yaml", "");
    expect(detectPackageManager(dir)).toBe("pnpm");
  });

  it("uses the packageManager field when there is no lockfile yet", () => {
    write("package.json", { name: "x", packageManager: "pnpm@9.12.0+sha512.abc" });
    expect(detectPackageManager(dir)).toBe("pnpm");
  });

  it("falls back to npm for a bare package.json and throws with nothing at all", () => {
    write("package.json", { name: "x" });
    expect(detectPackageManager(dir)).toBe("npm");
    rmSync(path.join(dir, "package.json"));
    expect(() => detectPackageManager(dir)).toThrow(/No package.json or lockfile found/);
  });

  it("detects npm-shrinkwrap.json as npm", () => {
    write("package.json", { name: "x", packageManager: "npm@10.0.0" });
    write("npm-shrinkwrap.json", "{}");
    expect(detectPackageManager(dir)).toBe("npm");
  });
});

describe("readPackageManagerField", () => {
  it.each([
    ["bun@1.1.0", "bun"],
    ["pnpm@9.0.0+sha256.deadbeef", "pnpm"],
    ["yarn@4.5.0", "yarn"],
    ["npm@10.8.0", "npm"],
    ["deno@2.0.0", null],
    [42, null],
  ])("%s -> %s", (field, expected) => {
    write("package.json", { name: "x", packageManager: field });
    expect(readPackageManagerField(dir)).toBe(expected);
  });

  it("returns null for a missing or malformed package.json", () => {
    expect(readPackageManagerField(dir)).toBeNull();
    write("package.json", "{ not json");
    expect(readPackageManagerField(dir)).toBeNull();
  });
});

describe("resolvePackageManager: workspace packages", () => {
  function workspace(rootLock: string | null, rootExtra: Record<string, unknown> = {}): string {
    write("package.json", { name: "root", private: true, workspaces: ["packages/*"], ...rootExtra });
    if (rootLock) write(rootLock, "");
    write("packages/a/package.json", { name: "a", dependencies: { ms: "2.0.0" } });
    return path.join(dir, "packages", "a");
  }

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
  ] as const)("a package under a root with %s resolves to %s at the root", (lock, pm) => {
    const pkg = workspace(lock);
    expect(detectPackageManager(pkg)).toBe("npm"); // the naive per-directory answer
    expect(resolvePackageManager(pkg)).toEqual({ pm, lockRoot: dir });
  });

  it("finds a pnpm workspace root via pnpm-workspace.yaml", () => {
    write("package.json", { name: "root", private: true });
    write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    write("pnpm-lock.yaml", "");
    write("packages/a/package.json", { name: "a" });
    expect(resolvePackageManager(path.join(dir, "packages", "a"))).toEqual({ pm: "pnpm", lockRoot: dir });
  });

  it("uses the workspace root's packageManager field when no lockfile exists yet", () => {
    const pkg = workspace(null, { packageManager: "bun@1.2.0" });
    expect(resolvePackageManager(pkg)).toEqual({ pm: "bun", lockRoot: dir });
  });

  it("a package's own lockfile wins over the root's", () => {
    const pkg = workspace("yarn.lock");
    write("packages/a/bun.lock", "{}");
    expect(resolvePackageManager(pkg)).toEqual({ pm: "bun", lockRoot: pkg });
  });

  it("a standalone project resolves to itself", () => {
    write("package.json", { name: "x" });
    write("bun.lock", "{}");
    expect(resolvePackageManager(dir)).toEqual({ pm: "bun", lockRoot: dir });
  });

  it("findLockfileRoot reports Bun lockfiles at the workspace root", () => {
    const pkg = workspace("bun.lockb");
    expect(findLockfileRoot(pkg)).toEqual({ dir, lockfile: "bun.lockb" });
  });
});

describe("detectMonorepo: Bun workspaces", () => {
  it.each([
    ["bun.lock", {}],
    ["bun.lockb", {}],
    ["bunfig.toml", {}],
    [null, { packageManager: "bun@1.2.0" }],
  ] as const)("labels package.json workspaces with %s as bun-workspaces", (marker, extra) => {
    write("package.json", { name: "root", private: true, workspaces: ["packages/*"], ...extra });
    if (marker) write(marker, "");
    write("packages/a/package.json", { name: "a" });
    write("packages/b/package.json", { name: "b" });
    const info = detectMonorepo(dir);
    expect(info.type).toBe("bun-workspaces");
    expect(info.workspaces.map((w) => w.name)).toEqual(["a", "b"]);
  });

  it("still labels plain npm workspaces as npm-workspaces", () => {
    write("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
    write("package-lock.json", "{}");
    write("packages/a/package.json", { name: "a" });
    expect(detectMonorepo(dir).type).toBe("npm-workspaces");
  });
});

describe("parseBunOutdated", () => {
  const ascii = [
    "bun outdated v1.4.4 (38afee6c8)",
    "|-----------------------------------------|",
    "| Package     | Current | Update | Latest |",
    "|-------------|---------|--------|--------|",
    "| ms          | 2.0.0   | 2.0.0  | 2.1.3  |",
    "|-------------|---------|--------|--------|",
    "| chalk (dev) | 4.1.2   | 4.1.2  | 6.0.1  |",
    "|-----------------------------------------|",
    "",
  ].join("\n");

  it("parses the plain table Bun prints when stdout is not a TTY (captured from bun 1.4)", () => {
    expect(parseBunOutdated(ascii)).toEqual([
      { name: "ms", current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", type: "dependencies" },
      { name: "chalk", current: "4.1.2", wanted: "4.1.2", latest: "6.0.1", type: "devDependencies" },
    ]);
  });

  it("parses the coloured box-drawing table (FORCE_COLOR) and scoped/peer/optional names", () => {
    const boxed = [
      "\x1b[0m\x1b[1mbun outdated \x1b[0m\x1b[2mv1.4.4\x1b[0m",
      "┌──────────────────┬─────────┬────────┬────────┐",
      "│ \x1b[1m\x1b[34mPackage\x1b[0m          │ \x1b[1m\x1b[34mCurrent\x1b[0m │ \x1b[1m\x1b[34mUpdate\x1b[0m │ \x1b[1m\x1b[34mLatest\x1b[0m │",
      "├──────────────────┼─────────┼────────┼────────┤",
      "│ @types/node\x1b[2m (dev)\x1b[0m │ 20.1.0  │ \x1b[2m20.1.0\x1b[0m │ \x1b[31m22.0.0\x1b[0m │",
      "│ react\x1b[2m (peer)\x1b[0m     │ 18.2.0  │ 18.3.1 │ 19.0.0 │",
      "│ fsevents (optional) │ 2.3.2 │ 2.3.3 │ 2.3.3 │",
      "└──────────────────┴─────────┴────────┴────────┘",
    ].join("\n");
    expect(parseBunOutdated(boxed)).toEqual([
      { name: "@types/node", current: "20.1.0", wanted: "20.1.0", latest: "22.0.0", type: "devDependencies" },
      { name: "react", current: "18.2.0", wanted: "18.3.1", latest: "19.0.0", type: "peerDependencies" },
      { name: "fsevents", current: "2.3.2", wanted: "2.3.3", latest: "2.3.3", type: "optionalDependencies" },
    ]);
  });

  it("finds columns by header, so the --filter Workspace column is harmless", () => {
    const ws = [
      "| Package     | Current | Update | Latest | Workspace |",
      "|-------------|---------|--------|--------|-----------|",
      "| ms          | 2.0.0   | 2.0.0  | 2.1.3  | a         |",
    ].join("\n");
    expect(parseBunOutdated(ws)).toEqual([
      { name: "ms", current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", type: "dependencies" },
    ]);
  });

  it("returns [] when Bun prints only its banner (everything up to date)", () => {
    expect(parseBunOutdated("bun outdated v1.4.4 (38afee6c8)\n")).toEqual([]);
    expect(parseBunOutdated("")).toEqual([]);
  });

  it("throws instead of reporting 'up to date' when the table format is unrecognised", () => {
    expect(() => parseBunOutdated("| Name | Have | Want |\n| ms | 1 | 2 |")).toThrow(/Unrecognised `bun outdated`/);
  });
});

describe("Bun commands", () => {
  beforeEach(() => {
    write("package.json", {
      name: "x",
      scripts: { test: "vitest run" },
      dependencies: { ms: "2.0.0" },
      devDependencies: { chalk: "~4.1.2" },
    });
    write("bun.lock", "{}");
  });

  it("getAddArgs keeps exact pins and devDependencies with Bun's --exact/--dev flags", () => {
    expect(getAddArgs("bun", "ms", "2.1.3", { range: "2.0.0", dev: false })).toEqual(["add", "ms@2.1.3", "--exact"]);
    expect(getAddArgs("bun", "chalk", "4.1.3", { range: "~4.1.2", dev: true })).toEqual([
      "add",
      "chalk@~4.1.3",
      "--dev",
    ]);
  });

  it("installs, reinstalls and tests with bun (bun run test, not Bun's own test runner)", async () => {
    await reinstallDependencies(dir);
    await runTests(dir);
    expect(run.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["bun", ["install"]],
      ["bun", ["run", "test"]],
    ]);
  });

  it("getOutdatedPackages parses `bun outdated` (no --json flag exists)", async () => {
    run.mockResolvedValueOnce({
      stdout: "| Package | Current | Update | Latest |\n|---|---|---|---|\n| ms | 2.0.0 | 2.0.0 | 2.1.3 |\n",
      stderr: "",
      exitCode: 0,
    });
    await expect(getOutdatedPackages(dir)).resolves.toEqual([
      { name: "ms", current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", type: "dependencies" },
    ]);
    expect(run).toHaveBeenCalledWith("bun", ["outdated"], dir, [0, 1]);
  });

  it("getOutdatedPackages surfaces a bun error instead of returning []", async () => {
    run.mockResolvedValueOnce({
      stdout: "bun outdated v1.4.4\n",
      stderr: "error: missing lockfile, nothing outdated\nnote: run 'bun install' first\n",
      exitCode: 1,
    });
    await expect(getOutdatedPackages(dir)).rejects.toMatchObject({
      code: "OUTDATED_FAILED",
      message: expect.stringContaining("missing lockfile"),
    });
  });

  it("audit is reported as unsupported for Bun rather than silently passing", async () => {
    await expect(runAudit(dir)).rejects.toThrow(BUN_AUDIT_UNSUPPORTED);
    await expect(runAuditFix(dir)).rejects.toThrow(BUN_AUDIT_UNSUPPORTED);
    expect(run).not.toHaveBeenCalled();
  });

  it("names Bun's lockfiles and commands", () => {
    expect(getLockfileName("bun")).toBe("bun.lock");
    expect(getLockfileNames("bun")).toEqual(["bun.lock", "bun.lockb"]);
    expect(getLockfileNames("pnpm")).toEqual(["pnpm-lock.yaml"]);
    expect(getInstallCommand("bun")).toBe("bun install");
    expect(getAddCommand("bun", "ms", "2.1.3")).toBe("bun add ms@2.1.3");
  });
});

describe("backups and rollback cover Bun lockfiles", () => {
  it("getBackupFileList tracks bun.lock and bun.lockb, at the workspace root too", () => {
    expect(getBackupFileList("/r/packages/a", "bun", "/r")).toEqual([
      path.join("/r/packages/a", "package.json"),
      path.join("/r/packages/a", "bun.lock"),
      path.join("/r/packages/a", "bun.lockb"),
      path.join("/r", "bun.lock"),
      path.join("/r", "bun.lockb"),
    ]);
  });

  it("Bun lockfiles are restorable", () => {
    expect(RESTORABLE_BASENAMES.has("bun.lock")).toBe(true);
    expect(RESTORABLE_BASENAMES.has("bun.lockb")).toBe(true);
  });

  it("a directory with only a Bun lockfile is a node project", () => {
    write("bun.lock", "{}");
    expect(detectEcosystem(dir)).toBe("node");
  });
});

describe("scan (upshift scan --json / suggest) with Bun", () => {
  it("scans a Bun workspace package with bun outdated and reports no audit (unsupported)", async () => {
    write("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
    write("bun.lock", "{}");
    write("packages/a/package.json", { name: "a", dependencies: { ms: "2.0.0" } });
    run.mockResolvedValueOnce({
      stdout: "| Package | Current | Update | Latest |\n|---|---|---|---|\n| ms | 2.0.0 | 2.0.0 | 2.1.3 |\n",
      stderr: "",
      exitCode: 0,
    });
    const pkg = path.join(dir, "packages", "a");
    await expect(runScanForSuggest(pkg)).resolves.toEqual({
      packageManager: "bun",
      outdated: [{ name: "ms", current: "2.0.0", wanted: "2.0.0", latest: "2.1.3", type: "dependencies" }],
      vulnerabilities: null,
      auditError: { code: "AUDIT_UNSUPPORTED", message: BUN_AUDIT_UNSUPPORTED },
    });
    expect(run.mock.calls.map((c) => c[0])).toEqual(["bun"]);
  });

  it("getOutdatedDependencies('bun') throws OUTDATED_FAILED rather than reporting nothing outdated", async () => {
    write("package.json", { name: "x" });
    run.mockResolvedValueOnce({
      stdout: "",
      stderr: "error: lockfile had changes, but lockfile is frozen",
      exitCode: 1,
    });
    await expect(getOutdatedDependencies("bun", dir)).rejects.toMatchObject({ code: "OUTDATED_FAILED" });
  });
});
