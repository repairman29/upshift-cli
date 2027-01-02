import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import path from "path";
import os from "os";
import { batchExitCode, lockfilePeerConflicts, runBatchUpgrade } from "./batch-upgrade.js";
import { runCommand } from "./exec.js";
import { clearConfigCache } from "./config.js";
import { stubRegistry } from "./registry-fixtures.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = {
    start: () => spinner,
    succeed: () => spinner,
    fail: () => spinner,
    stop: () => spinner,
    text: "",
  };
  return { default: () => spinner };
});

/**
 * --isolate with peer-coupled packages, modelled on @stripe/stripe-js + @stripe/react-stripe-js:
 * react-stripe-js@3.1.0 peer-depends on stripe-js "^5.0.0", so bumping stripe-js 5.x → 6.x (or any
 * target the range rejects) is a peer conflict. The fake npm below either refuses it with ERESOLVE
 * (npm's default) or accepts it and writes a lockfile that violates the range (legacy-peer-deps).
 */
describe("runBatchUpgrade --isolate: peer-dependency conflicts roll back cleanly", () => {
  let dir: string;
  let mode: "eresolve" | "legacy";
  let failReinstall: boolean;
  const initialPkg = {
    name: "shop",
    version: "1.0.0",
    scripts: { test: "fake" },
    dependencies: { "@stripe/stripe-js": "^5.0.0", "@stripe/react-stripe-js": "^3.1.0", lodash: "^4.17.0" },
  };
  const lockFor = (stripe: string, lodash = "4.17.0") => ({
    name: "shop",
    lockfileVersion: 3,
    packages: {
      "": { name: "shop", dependencies: {} },
      "node_modules/@stripe/stripe-js": { version: stripe },
      "node_modules/@stripe/react-stripe-js": {
        version: "3.1.0",
        peerDependencies: { "@stripe/stripe-js": "^5.0.0" },
      },
      "node_modules/lodash": { version: lodash },
    },
  });
  const pkgPath = () => path.join(dir, "package.json");
  const lockPath = () => path.join(dir, "package-lock.json");
  const readPkg = () => JSON.parse(readFileSync(pkgPath(), "utf8"));
  const readLock = () => JSON.parse(readFileSync(lockPath(), "utf8"));
  let outdated: Record<string, { current: string; wanted: string; latest: string }>;
  let testedWith: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-peer-"));
    stubRegistry({ "@stripe/stripe-js": "5.9.0", lodash: "4.17.21" });
    writeFileSync(pkgPath(), JSON.stringify(initialPkg, null, 2));
    writeFileSync(lockPath(), JSON.stringify(lockFor("5.2.0"), null, 2));
    mode = "eresolve";
    failReinstall = false;
    testedWith = [];
    outdated = {
      // 5.9.0 is outside react-stripe-js's (fake) "~5.2.0" peer range, see the install mock
      "@stripe/stripe-js": { current: "5.2.0", wanted: "5.2.0", latest: "5.9.0" },
      lodash: { current: "4.17.0", wanted: "4.17.21", latest: "4.17.21" },
    };
    clearConfigCache();
    vi.mocked(runCommand).mockReset();
    vi.mocked(runCommand).mockImplementation(async (cmd, args) => {
      expect(cmd).toBe("npm");
      if (args[0] === "outdated") return { stdout: JSON.stringify(outdated), stderr: "", exitCode: 1 };
      if (args[0] === "install" && args[1]) {
        const at = args[1].lastIndexOf("@");
        const name = args[1].slice(0, at);
        const version = args[1].slice(at + 1);
        // Pretend react-stripe-js's real range is "~5.2.0" so 5.9.0 violates it.
        const violates = name === "@stripe/stripe-js";
        if (violates && mode === "eresolve") {
          throw Object.assign(new Error("Command failed: npm install"), {
            stderr: [
              "npm error code ERESOLVE",
              "npm error ERESOLVE unable to resolve dependency tree",
              "npm error Found: @stripe/stripe-js@5.9.0",
              'npm error peer @stripe/stripe-js@"~5.2.0" from @stripe/react-stripe-js@3.1.0',
            ].join("\n"),
          });
        }
        const pkg = readPkg();
        pkg.dependencies[name] = `^${version}`;
        writeFileSync(pkgPath(), JSON.stringify(pkg, null, 2));
        const lock = readLock();
        lock.packages[`node_modules/${name}`].version = version;
        if (violates) {
          lock.packages["node_modules/@stripe/react-stripe-js"].peerDependencies["@stripe/stripe-js"] = "~5.2.0";
        }
        writeFileSync(lockPath(), JSON.stringify(lock, null, 2));
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "install") {
        if (failReinstall) throw Object.assign(new Error("Command failed: npm install"), { stderr: "EACCES\n" });
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "test") {
        testedWith.push(JSON.stringify(readPkg().dependencies));
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("an ERESOLVE refusal is recorded as a peer failure, reverted byte-for-byte, and the rest still land", async () => {
    const lockBefore = readFileSync(lockPath(), "utf8");
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });

    expect(report.failed).toEqual([
      {
        name: "@stripe/stripe-js",
        from: "5.2.0",
        to: "5.9.0",
        type: "minor",
        stage: "peer",
        reason: "@stripe/react-stripe-js@3.1.0 requires peer @stripe/stripe-js@~5.2.0 (found @stripe/stripe-js@5.9.0).",
      },
    ]);
    expect(report.upgraded.map((u) => u.name)).toEqual(["lodash"]);
    expect(readPkg().dependencies["@stripe/stripe-js"]).toBe("^5.0.0");
    expect(readLock().packages["node_modules/@stripe/stripe-js"].version).toBe("5.2.0");
    expect(lockfilePeerConflicts([lockPath()])).toEqual([]);
    expect(lockBefore).toContain('"version": "5.2.0"');
    expect(batchExitCode(report)).toBe(1);
  });

  it("an install that succeeds but locks a peer violation (legacy-peer-deps) is reverted before tests run", async () => {
    mode = "legacy";
    const lockBefore = readFileSync(lockPath());
    outdated = { "@stripe/stripe-js": outdated["@stripe/stripe-js"] };
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });

    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]).toMatchObject({ name: "@stripe/stripe-js", stage: "peer" });
    expect(report.failed[0].reason).toMatch(
      /@stripe\/react-stripe-js@3\.1\.0 requires peer @stripe\/stripe-js@~5\.2\.0/
    );
    expect(report.upgraded).toEqual([]);
    // never tested on a broken tree; lockfile and manifest restored exactly
    expect(testedWith).toEqual([]);
    expect(readFileSync(lockPath()).equals(lockBefore)).toBe(true);
    expect(readPkg()).toEqual(initialPkg);
    expect(lockfilePeerConflicts([lockPath()])).toEqual([]);
  });

  it("a peer conflict that already existed before the batch does not block an unrelated upgrade", async () => {
    const lock = lockFor("5.2.0");
    lock.packages["node_modules/@stripe/react-stripe-js"].peerDependencies["@stripe/stripe-js"] = "^4.0.0";
    writeFileSync(lockPath(), JSON.stringify(lock, null, 2));
    outdated = { lodash: outdated.lodash };

    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });
    expect(report.failed).toEqual([]);
    expect(report.upgraded.map((u) => u.name)).toEqual(["lodash"]);
    expect(report.tests).toBe("passed");
  });

  it("removes a lockfile that the failed install created (none existed before)", async () => {
    // A failing install that writes a fresh lockfile where none existed must not leave it behind.
    vi.mocked(runCommand).mockImplementation(async (_cmd, args) => {
      if (args[0] === "outdated") {
        return {
          stdout: JSON.stringify({ "@stripe/stripe-js": outdated["@stripe/stripe-js"] }),
          stderr: "",
          exitCode: 1,
        };
      }
      if (args[0] === "install" && args[1]) {
        writeFileSync(lockPath(), JSON.stringify({ lockfileVersion: 3, packages: {} }));
        throw Object.assign(new Error("Command failed"), { stderr: "npm error code ETARGET\n" });
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    rmSync(lockPath(), { force: true });
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });
    expect(report.failed.map((f) => [f.name, f.stage, f.reason])).toEqual([
      ["@stripe/stripe-js", "install", "npm error code ETARGET"],
    ]);
    expect(existsSync(lockPath())).toBe(false);
  });

  it("stops and reports the rest as skipped when restoring after a failure fails", async () => {
    failReinstall = true;
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });

    expect(report.failed.map((f) => [f.name, f.stage])).toEqual([
      ["@stripe/stripe-js", "peer"],
      ["lodash", "skipped"],
    ]);
    expect(report.failed[1].reason).toMatch(/restoring the tree after @stripe\/stripe-js failed/);
    expect(report.upgraded).toEqual([]);
    // lodash was never installed on top of the unknown tree
    const installs = vi.mocked(runCommand).mock.calls.filter(([, a]) => a[0] === "install" && a[1]);
    expect(installs.map(([, a]) => a[1])).toEqual(["@stripe/stripe-js@5.9.0"]);
    expect(batchExitCode(report)).toBe(1);
  });

  it("a v1 lockfile rewritten by the revert's own reinstall is put back byte-for-byte", async () => {
    const before = JSON.stringify({ lockfileVersion: 1, dependencies: {} });
    writeFileSync(lockPath(), before);
    outdated = { "@stripe/stripe-js": outdated["@stripe/stripe-js"] };
    const npm = vi.mocked(runCommand).getMockImplementation()!;
    vi.mocked(runCommand).mockImplementation(async (cmd, args, cwd) => {
      if (args[0] === "install" && !args[1]) writeFileSync(lockPath(), '{"lockfileVersion":3}');
      return npm(cmd, args, cwd);
    });
    await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true });
    expect(readFileSync(lockPath(), "utf8")).toBe(before);
  });

  it("the report says unverified, never passed, when no real test ran", async () => {
    outdated = { lodash: outdated.lodash };
    const pkg = { ...initialPkg, scripts: { test: 'echo "Error: no test specified" && exit 1' } };
    writeFileSync(pkgPath(), JSON.stringify(pkg));
    const none = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true });
    expect([none.tests, none.verification, none.upgraded.length]).toEqual(["none", "unverified", 1]);

    writeFileSync(pkgPath(), JSON.stringify(initialPkg));
    const skipped = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, skipTests: true });
    expect([skipped.tests, skipped.verification]).toEqual(["skipped", "unverified"]);

    const passed = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true });
    expect([passed.tests, passed.verification]).toEqual(["passed", "passed"]);
  });
});
