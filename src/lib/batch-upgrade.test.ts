import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import path from "path";
import os from "os";
import {
  classifyUpgrade,
  selectCandidates,
  failureReason,
  batchExitCode,
  runBatchUpgrade,
  type BatchReport,
} from "./batch-upgrade.js";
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

describe("classifyUpgrade", () => {
  it("classifies major/minor/patch bumps", () => {
    expect(classifyUpgrade("1.2.3", "2.0.0")).toBe("major");
    expect(classifyUpgrade("1.2.3", "1.3.0")).toBe("minor");
    expect(classifyUpgrade("1.2.3", "1.2.4")).toBe("patch");
  });

  it("returns null when the target is not newer (no same-version 'upgrades')", () => {
    expect(classifyUpgrade("1.2.3", "1.2.3")).toBeNull();
    expect(classifyUpgrade("1.2.3", "1.2.0")).toBeNull();
  });

  it("returns null for unparseable versions", () => {
    expect(classifyUpgrade("", "1.0.0")).toBeNull();
    expect(classifyUpgrade("git+ssh://x", "not-a-version")).toBeNull();
  });
});

describe("selectCandidates", () => {
  it("upgrades an exact pin to the in-major latest under --all-minor (wanted === current)", () => {
    const [c] = selectCandidates([{ name: "pinned", current: "7.0.0", wanted: "7.0.0", latest: "7.8.6" }], "minor");
    expect(c).toMatchObject({ name: "pinned", current: "7.0.0", target: "7.8.6", upgradeType: "minor" });
  });

  it("falls back to the in-range wanted when latest is a new major", () => {
    const [c] = selectCandidates([{ name: "x", current: "4.0.0", wanted: "4.1.2", latest: "6.0.1" }], "minor");
    expect(c).toMatchObject({ target: "4.1.2", upgradeType: "minor" });
  });

  it("drops a package when neither latest nor wanted fits the mode", () => {
    expect(selectCandidates([{ name: "x", current: "4.1.2", wanted: "4.1.2", latest: "6.0.1" }], "minor")).toEqual([]);
    expect(selectCandidates([{ name: "x", current: "1.0.0", wanted: "1.0.0", latest: "1.1.0" }], "patch")).toEqual([]);
  });

  it("uses wanted as current when npm omits current (fresh checkout, no node_modules)", () => {
    const outdated = [
      { name: "a", wanted: "7.0.0", latest: "7.8.6" },
      { name: "b", wanted: "2.1.3", latest: "2.1.3" },
    ] as unknown as Parameters<typeof selectCandidates>[0];
    const out = selectCandidates(outdated, "minor");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: "a", current: "7.0.0", target: "7.8.6" });
  });

  it("--all takes latest including majors; --all-patch only same-minor targets", () => {
    const outdated = [
      { name: "maj", current: "1.0.0", wanted: "1.0.5", latest: "2.0.0" },
      { name: "pat", current: "1.0.0", wanted: "1.0.0", latest: "1.0.9" },
    ];
    expect(selectCandidates(outdated, "all").map((c) => [c.name, c.target])).toEqual([
      ["maj", "2.0.0"],
      ["pat", "1.0.9"],
    ]);
    expect(selectCandidates(outdated, "patch").map((c) => [c.name, c.target])).toEqual([
      ["maj", "1.0.5"],
      ["pat", "1.0.9"],
    ]);
  });
});

describe("failureReason", () => {
  it("prefers a recognizable npm error line from stderr", () => {
    const err = Object.assign(new Error("Command failed: npm install x@9 (exit 1)"), {
      stderr: "npm error code ETARGET\nnpm error notarget No matching version found for x@9.\nnpm error\n",
    });
    expect(failureReason(err)).toBe("npm error code ETARGET");
  });

  it("falls back to the error message and truncates long lines", () => {
    expect(failureReason(new Error("boom"))).toBe("boom");
    expect(failureReason(new Error("x".repeat(500))).length).toBeLessThanOrEqual(200);
  });
});

describe("batchExitCode", () => {
  const base: BatchReport = {
    schemaVersion: 1,
    ecosystem: "npm",
    mode: "minor",
    dryRun: false,
    isolate: true,
    planned: [],
    upgraded: [],
    failed: [],
    tests: "passed",
    rolledBack: false,
  };
  it("is 0 when everything landed or there was nothing to do", () => {
    expect(batchExitCode(base)).toBe(0);
    expect(batchExitCode({ ...base, tests: "none" })).toBe(0);
  });
  it("is 1 when any package failed or tests failed", () => {
    expect(
      batchExitCode({
        ...base,
        failed: [{ name: "x", from: "1", to: "2", type: "major", stage: "install", reason: "e" }],
      })
    ).toBe(1);
    expect(batchExitCode({ ...base, tests: "failed" })).toBe(1);
  });
});

/**
 * runBatchUpgrade against a temp project with a fake npm (runCommand mocked): `npm install x@v`
 * edits package.json, `npm test` fails while any "breaking" package is at its new version.
 */
describe("runBatchUpgrade (npm, fake package manager)", () => {
  let dir: string;
  const breaking = new Set<string>();
  const initialPkg = {
    name: "fixture",
    version: "1.0.0",
    scripts: { test: "fake" },
    dependencies: { good: "1.0.0", bad: "^2.0.0" },
    devDependencies: { tool: "3.0.0" },
  };
  const outdated = {
    good: { current: "1.0.0", wanted: "1.0.0", latest: "1.4.0" },
    bad: { current: "2.0.0", wanted: "2.3.0", latest: "2.3.0" },
    tool: { current: "3.0.0", wanted: "3.0.0", latest: "3.0.1" },
  };
  const readPkg = () => JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-batch-"));
    stubRegistry({ good: "1.4.0", bad: "2.3.0", tool: "3.0.1", missing: "1.0.1" });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify(initialPkg, null, 2));
    writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3}');
    breaking.clear();
    clearConfigCache();
    vi.mocked(runCommand).mockReset();
    vi.mocked(runCommand).mockImplementation(async (cmd, args) => {
      expect(cmd).toBe("npm");
      if (args[0] === "outdated") return { stdout: JSON.stringify(outdated), stderr: "", exitCode: 1 };
      if (args[0] === "install" && args[1]) {
        const at = args[1].lastIndexOf("@");
        const name = args[1].slice(0, at);
        const version = args[1].slice(at + 1);
        if (name === "missing") {
          throw Object.assign(new Error("Command failed"), { stderr: "npm error code E404\n" });
        }
        const pkg = readPkg();
        const section = args.includes("--save-dev") ? "devDependencies" : "dependencies";
        const exact = args.includes("--save-exact");
        pkg[section][name] = exact || /^[~^]/.test(version) ? version : `^${version}`;
        writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "test") {
        const deps = readPkg().dependencies as Record<string, string>;
        for (const name of breaking) {
          if (deps[name] && deps[name] !== initialPkg.dependencies[name as "bad"]) {
            throw Object.assign(new Error("Command failed: npm test (exit 1)"), {
              stderr: `${name} broke the build\n`,
            });
          }
        }
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("--isolate keeps passing upgrades, reverts only the failing one, and reports both", async () => {
    breaking.add("bad");
    const reportPath = path.join(dir, "report.json");
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true, isolate: true, reportPath });

    expect(report.upgraded.map((u) => u.name)).toEqual(["good", "tool"]);
    expect(report.failed).toEqual([
      { name: "bad", from: "2.0.0", to: "2.3.0", type: "minor", stage: "test", reason: "bad broke the build" },
    ]);
    expect(report.tests).toBe("failed");
    expect(batchExitCode(report)).toBe(1);

    const pkg = readPkg();
    // exact pins stay exact, the reverted package keeps its original range, dev deps stay dev
    expect(pkg.dependencies).toEqual({ good: "1.4.0", bad: "^2.0.0" });
    expect(pkg.devDependencies).toEqual({ tool: "3.0.1" });
    // the revert reinstalled from the restored lockfile
    expect(runCommand).toHaveBeenCalledWith("npm", ["install"], dir);

    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual(report);
  });

  it("without --isolate a test failure rolls back the whole batch", async () => {
    breaking.add("bad");
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", yes: true });
    expect(report.tests).toBe("failed");
    expect(report.rolledBack).toBe(true);
    expect(report.upgraded).toEqual([]);
    expect(readPkg().dependencies).toEqual(initialPkg.dependencies);
    expect(batchExitCode(report)).toBe(1);
  });

  it("records install failures with a reason and keeps going", async () => {
    outdatedOverride({ missing: { current: "1.0.0", wanted: "1.0.0", latest: "1.0.1" } });
    const report = await runBatchUpgrade({ cwd: dir, mode: "patch", yes: true, isolate: true });
    expect(report.failed).toEqual([
      { name: "missing", from: "1.0.0", to: "1.0.1", type: "patch", stage: "install", reason: "npm error code E404" },
    ]);
    expect(report.upgraded.map((u) => u.name)).toEqual(["tool"]);
  });

  it("--dry-run plans without installing", async () => {
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", dryRun: true });
    expect(report.planned.map((p) => `${p.name}@${p.to}`)).toEqual(["good@1.4.0", "bad@2.3.0", "tool@3.0.1"]);
    expect(report.upgraded).toEqual([]);
    expect(vi.mocked(runCommand).mock.calls.every(([, args]) => args[0] === "outdated")).toBe(true);
    expect(readPkg()).toEqual(initialPkg);
  });

  it("refuses (throws) instead of silently exiting 0 when not a TTY and --yes is missing", async () => {
    const isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(runBatchUpgrade({ cwd: dir, mode: "minor" })).rejects.toThrow(/--yes/);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
    }
    expect(readPkg()).toEqual(initialPkg);
  });

  function outdatedOverride(extra: Record<string, { current: string; wanted: string; latest: string }>) {
    const impl = vi.mocked(runCommand).getMockImplementation()!;
    vi.mocked(runCommand).mockImplementation(async (cmd, args, cwd, allowed) => {
      if (args[0] === "outdated") {
        return { stdout: JSON.stringify({ tool: outdated.tool, ...extra }), stderr: "", exitCode: 1 };
      }
      return impl(cmd, args, cwd, allowed);
    });
  }
});
