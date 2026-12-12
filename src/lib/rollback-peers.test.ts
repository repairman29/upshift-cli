import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { createManifestBackup, describeBackupUpgrade } from "./backup.js";
import { backupPeerConflicts, findConsistentBackup, findLockfilePeerConflicts } from "./rollback-peers.js";
import { runRollback } from "./rollback.js";
import { runCommand } from "./exec.js";
import { confirm, select } from "@inquirer/prompts";

vi.mock("./exec.js", () => ({
  runCommand: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));
vi.mock("@inquirer/prompts", () => ({ confirm: vi.fn(), select: vi.fn() }));

/** A package-lock.json v3 with react and react-dom at the given versions (react-dom peers on its own major). */
function reactLock(react: string, reactDom: string) {
  return {
    name: "app",
    lockfileVersion: 3,
    packages: {
      "": { name: "app", dependencies: { react, "react-dom": reactDom } },
      "node_modules/react": { version: react },
      "node_modules/react-dom": { version: reactDom, peerDependencies: { react: `^${reactDom}` } },
    },
  };
}

function pkgJson(react: string, reactDom: string) {
  return { name: "app", version: "1.0.0", dependencies: { react, "react-dom": reactDom } };
}

describe("findLockfilePeerConflicts", () => {
  it("flags react@19 locked next to react-dom@18", () => {
    expect(findLockfilePeerConflicts(reactLock("19.3.1", "18.3.1"))).toEqual([
      { peer: "react", required: "^18.3.1", found: "19.3.1", requiredBy: "react-dom", requiredByVersion: "18.3.1" },
    ]);
  });

  it("accepts consistent trees", () => {
    expect(findLockfilePeerConflicts(reactLock("18.3.1", "18.3.1"))).toEqual([]);
    expect(findLockfilePeerConflicts(reactLock("19.3.1", "19.3.1"))).toEqual([]);
  });

  it("resolves peers from the nearest node_modules, like Node", () => {
    const lock = {
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/react": { version: "19.3.1" },
        "node_modules/legacy": { version: "1.0.0" },
        "node_modules/legacy/node_modules/react": { version: "17.0.2" },
        "node_modules/legacy/node_modules/react-dom": { version: "17.0.2", peerDependencies: { react: "^17.0.2" } },
      },
    };
    expect(findLockfilePeerConflicts(lock)).toEqual([]);
  });

  it("ignores missing peers, non-semver versions, links and malformed lockfiles", () => {
    expect(
      findLockfilePeerConflicts({
        packages: {
          "node_modules/a": { version: "1.0.0", peerDependencies: { missing: "^1.0.0", git: "^1.0.0" } },
          "node_modules/git": { version: "github:org/git#abc" },
          "node_modules/linked": { link: true, peerDependencies: { a: "^9" } },
        },
      })
    ).toEqual([]);
    expect(findLockfilePeerConflicts({})).toEqual([]);
  });
});

describe("rollback after upgrading react and react-dom one at a time", () => {
  let cwd: string;

  /** Write the project files, then back them up as `upgrade <pkg>` does. */
  function snapshot(react: string, reactDom: string, upgrade: { package: string; from: string; to: string }) {
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify(pkgJson(react, reactDom)));
    writeFileSync(path.join(cwd, "package-lock.json"), JSON.stringify(reactLock(react, reactDom)));
    return createManifestBackup(cwd, [path.join(cwd, "package.json"), path.join(cwd, "package-lock.json")], upgrade)
      .dir;
  }

  let logs: string;
  beforeEach(() => {
    vi.clearAllMocks();
    cwd = mkdtempSync(path.join(os.tmpdir(), "upshift-rollback-peers-"));
    logs = "";
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs += args.join(" ") + "\n";
    });
    // upgrade react (backup: 18 + 18), then upgrade react-dom (backup: 19 + 18), leaving 19 + 19.
    const beforeReact = snapshot("18.3.1", "18.3.1", { package: "react", from: "18.3.1", to: "19.3.1" });
    const beforeReactDom = snapshot("19.3.1", "18.3.1", { package: "react-dom", from: "18.3.1", to: "19.3.1" });
    // Stamps must sort in creation order.
    expect(beforeReact < beforeReactDom).toBe(true);
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify(pkgJson("19.3.1", "19.3.1")));
    writeFileSync(path.join(cwd, "package-lock.json"), JSON.stringify(reactLock("19.3.1", "19.3.1")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  function restoredDeps() {
    return JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).dependencies;
  }

  it("backups record the upgrade they were taken before", () => {
    const dirs = path.join(cwd, ".upshift", "backups");
    const labels = ["react 18.3.1 → 19.3.1", "react-dom 18.3.1 → 19.3.1"];
    const stamps = readdirSync(dirs).sort();
    expect(stamps.map((s) => describeBackupUpgrade(path.join(dirs, s)))).toEqual(labels);
  });

  it("the in-between backup is detected as inconsistent and the older one as consistent", () => {
    const root = path.join(cwd, ".upshift", "backups");
    const dirs = readdirSync(root)
      .sort()
      .reverse()
      .map((s) => path.join(root, s));
    expect(backupPeerConflicts(dirs[0])).toHaveLength(1);
    expect(backupPeerConflicts(dirs[1])).toEqual([]);
    expect(findConsistentBackup(dirs, 0)).toBe(1);
  });

  it("rollback --yes restores react@18 + react-dom@18 together instead of the broken in-between state", async () => {
    await runRollback({ cwd, yes: true });
    expect(restoredDeps()).toEqual({ react: "18.3.1", "react-dom": "18.3.1" });
    expect(runCommand).toHaveBeenCalledWith("npm", ["install"], cwd);
    expect(logs).toContain("react-dom@18.3.1 needs react@^18.3.1, but react@19.3.1 is locked");
    expect(logs).toContain("undoing react-dom 18.3.1 → 19.3.1; react 18.3.1 → 19.3.1");
  });

  it("interactive confirm: accepting restores the consistent backup, declining cancels", async () => {
    const tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      vi.mocked(confirm).mockResolvedValueOnce(false);
      await runRollback({ cwd });
      expect(restoredDeps()).toEqual({ react: "19.3.1", "react-dom": "19.3.1" });
      expect(runCommand).not.toHaveBeenCalled();

      vi.mocked(confirm).mockResolvedValueOnce(true);
      await runRollback({ cwd });
      expect(restoredDeps()).toEqual({ react: "18.3.1", "react-dom": "18.3.1" });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true });
    }
  });

  it("rollback -i: picking the in-between backup and declining the switch restores exactly that pick", async () => {
    vi.mocked(select).mockResolvedValueOnce(0);
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await runRollback({ cwd, interactive: true });
    expect(restoredDeps()).toEqual({ react: "19.3.1", "react-dom": "18.3.1" });
  });

  it("restores the latest backup unchanged when it is already consistent", async () => {
    // A third upgrade on a consistent tree (e.g. lodash) makes the newest backup consistent.
    snapshot("19.3.1", "19.3.1", { package: "lodash", from: "4.17.20", to: "4.17.21" });
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ name: "later" }));
    await runRollback({ cwd, yes: true });
    expect(restoredDeps()).toEqual({ react: "19.3.1", "react-dom": "19.3.1" });
    expect(logs).not.toContain("mismatched peer dependencies");
  });
});
