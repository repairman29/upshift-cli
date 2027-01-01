/**
 * Non-npm upgrade adapters (Python / Go / Ruby): tool detection, dry-run purity,
 * --to handling and rollback, with every subprocess mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const calls: string[][] = [];
type Responder = (cmd: string, args: string[]) => { stdout?: string } | Error;
let respond: Responder = () => ({ stdout: "" });

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const r = respond(cmd, args);
    if (r instanceof Error) throw r;
    return { stdout: r.stdout ?? "", stderr: "", exitCode: 0 };
  }),
}));

const py = await import("./upgrade-python.js");
const go = await import("./upgrade-go.js");
const rb = await import("./upgrade-ruby.js");

const dirs: string[] = [];
const savedPath = process.env.PATH;
let binDir = "";

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "upshift-adapter-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

/** Put fake executables on an isolated PATH (nothing else is resolvable). */
function onPath(...tools: string[]): void {
  for (const t of tools) {
    const f = path.join(binDir, t);
    writeFileSync(f, "#!/bin/sh\nexit 0\n");
    chmodSync(f, 0o755);
  }
}

let stdout = "";
beforeEach(() => {
  calls.length = 0;
  respond = () => ({ stdout: "" });
  binDir = mkdtempSync(path.join(tmpdir(), "upshift-bin-"));
  dirs.push(binDir);
  process.env.PATH = binDir;
  delete process.env.UPSHIFT_AUDIT_URL;
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.PATH = savedPath;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const PEP621 = '[project]\nname = "app"\ndependencies = ["requests>=2.0"]\n';
const POETRY = '[tool.poetry]\nname = "app"\n\n[tool.poetry.dependencies]\nrequests = "^2.0"\n';

describe("Python: package manager detection", () => {
  it("uses pip for a PEP 621 pyproject even when poetry is installed (bare pyproject ≠ poetry)", () => {
    onPath("poetry");
    expect(py.detectPythonPackageManager(project({ "pyproject.toml": PEP621 }))).toBe("pip");
  });

  it("uses poetry for a poetry project only when poetry is actually on PATH", () => {
    const dir = project({ "pyproject.toml": POETRY, "poetry.lock": "" });
    expect(py.detectPythonPackageManager(dir)).toBe("pip");
    onPath("poetry");
    expect(py.detectPythonPackageManager(dir)).toBe("poetry");
  });

  it("never spawns a probe (old un-awaited probe leaked an unhandled spawn ENOENT rejection)", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const dir = project({ "pyproject.toml": PEP621 });
      py.detectPythonPackageManager(dir);
      py.getTestCommandPython(dir);
      await new Promise((r) => setTimeout(r, 20));
      expect(calls).toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("Python: upgrade command", () => {
  it("honours --to under poetry (poetry update silently ignored it)", () => {
    expect(py.buildPythonUpgradeCommand("poetry", "requests", "2.32.3")).toEqual(["poetry", "add", "requests@^2.32.3"]);
    expect(py.buildPythonUpgradeCommand("poetry", "requests", null)).toEqual(["poetry", "update", "requests"]);
    expect(py.buildPythonUpgradeCommand("pip", "requests", "2.32.3")).toEqual([
      "pip",
      "install",
      "-U",
      "requests==2.32.3",
    ]);
    expect(py.buildPythonUpgradeCommand("pip", "requests", null)).toEqual(["pip", "install", "-U", "requests"]);
  });

  it("dry run writes nothing to the project and reports the real command", async () => {
    onPath("poetry");
    const dir = project({ "pyproject.toml": POETRY, "poetry.lock": "" });
    await py.runPythonUpgrade({ cwd: dir, packageName: "requests", toVersion: "2.32.3", dryRun: true });
    expect(existsSync(path.join(dir, ".upshift"))).toBe(false);
    expect(stdout).toContain("Package manager: poetry");
    expect(stdout).toContain("Command: poetry add requests@^2.32.3");
    expect(calls).toEqual([]);
  });

  it("offline: when pip cannot resolve 'latest', falls back to an unpinned upgrade", async () => {
    const dir = project({ "requirements.txt": "requests==2.0.0\n" });
    respond = (cmd, args) => (args[0] === "index" ? new Error("network unreachable") : { stdout: "" });
    await py.runPythonUpgrade({ cwd: dir, packageName: "requests", dryRun: false, skipTests: true });
    expect(calls).toContainEqual(["pip", "install", "-U", "requests"]);
  });

  it("restores manifests from this run's backup when the install fails", async () => {
    const dir = project({ "requirements.txt": "requests==2.0.0\n" });
    respond = (cmd, args) => {
      if (cmd === "pip" && args[0] === "install" && args[1] === "-U") {
        writeFileSync(path.join(dir, "requirements.txt"), "requests==BROKEN\n");
        return new Error("resolution failed");
      }
      return { stdout: "" };
    };
    await expect(
      py.runPythonUpgrade({ cwd: dir, packageName: "requests", toVersion: "9.9.9", dryRun: false })
    ).rejects.toThrow("resolution failed");
    expect(readFileSync(path.join(dir, "requirements.txt"), "utf8")).toBe("requests==2.0.0\n");
  });
});

describe("Python: test command", () => {
  it("returns null (skip) instead of a test runner that is not installed", () => {
    // Old behaviour: ["pytest"] regardless → spawn ENOENT → 'tests failed' → rollback of a good upgrade.
    expect(py.getTestCommandPython(project({ "requirements.txt": "", "tests/test_a.py": "" }))).toBeNull();
  });

  it("does not run poetry for a non-poetry pyproject", () => {
    onPath("poetry", "pytest");
    const dir = project({ "pyproject.toml": PEP621 + "[tool.pytest.ini_options]\n" });
    expect(py.getTestCommandPython(dir)).toEqual(["pytest"]);
  });

  it("uses poetry run pytest for a poetry project with tests", () => {
    onPath("poetry");
    expect(py.getTestCommandPython(project({ "pyproject.toml": POETRY, "tests/test_a.py": "" }))).toEqual([
      "poetry",
      "run",
      "pytest",
    ]);
  });

  it("needs a pytest signal: pytest with nothing to collect exits 5 and would force a rollback", () => {
    onPath("pytest");
    expect(py.getTestCommandPython(project({ "requirements.txt": "x==1\n" }))).toBeNull();
  });

  it("uses `make test` only when the Makefile has a test target", () => {
    onPath("make");
    expect(py.getTestCommandPython(project({ Makefile: "build:\n\techo hi\n" }))).toBeNull();
    expect(py.getTestCommandPython(project({ Makefile: "test:\n\tpytest\n" }))).toEqual(["make", "test"]);
  });
});

describe("Go adapter", () => {
  it("builds valid go get targets for module@version names and bare --to versions", () => {
    expect(go.goGetTarget("github.com/a/b")).toBe("github.com/a/b@latest");
    expect(go.goGetTarget("github.com/a/b@v1.2.3")).toBe("github.com/a/b@v1.2.3");
    expect(go.goGetTarget("github.com/a/b", "1.4.0")).toBe("github.com/a/b@v1.4.0");
    expect(go.goGetTarget("github.com/a/b", "v2.0.0-rc.1")).toBe("github.com/a/b@v2.0.0-rc.1");
    expect(go.goGetTarget("github.com/a/b@v1.0.0", "v1.1.0")).toBe("github.com/a/b@v1.1.0");
    // commit hashes / queries are passed through untouched
    expect(go.goGetTarget("github.com/a/b", "1a2b3c4")).toBe("github.com/a/b@1a2b3c4");
    expect(go.goGetTarget("github.com/a/b", "master")).toBe("github.com/a/b@master");
  });

  it("dry run writes nothing", async () => {
    const dir = project({ "go.mod": "module x\n\ngo 1.22\n" });
    await go.runGoUpgrade({ cwd: dir, packageName: "github.com/a/b@v1.2.3", dryRun: true });
    expect(existsSync(path.join(dir, ".upshift"))).toBe(false);
    expect(stdout).toContain("Command: go get github.com/a/b@v1.2.3");
  });

  it("restores go.mod / go.sum when `go get` fails (e.g. offline module proxy)", async () => {
    const dir = project({ "go.mod": "module x\n", "go.sum": "orig\n" });
    respond = (cmd, args) => {
      if (args[0] === "get") {
        writeFileSync(path.join(dir, "go.mod"), "module x\nrequire junk v0\n");
        return new Error("dial tcp: lookup proxy.golang.org: no such host");
      }
      return { stdout: "" };
    };
    await expect(go.runGoUpgrade({ cwd: dir, packageName: "github.com/a/b", dryRun: false })).rejects.toThrow(
      "no such host"
    );
    expect(readFileSync(path.join(dir, "go.mod"), "utf8")).toBe("module x\n");
  });
});

describe("Ruby adapter", () => {
  it("dry run writes nothing", async () => {
    const dir = project({ Gemfile: 'gem "rails"\n' });
    await rb.runRubyUpgrade({ cwd: dir, packageName: "rails", dryRun: true });
    expect(existsSync(path.join(dir, ".upshift"))).toBe(false);
    expect(stdout).toContain("Command: bundle update rails");
  });

  it("restores Gemfile.lock when bundle update fails", async () => {
    const dir = project({ Gemfile: 'gem "rails"\n', "Gemfile.lock": "rails (7.0.0)\n" });
    respond = (cmd, args) => {
      if (args[0] === "update") {
        writeFileSync(path.join(dir, "Gemfile.lock"), "half-written");
        return new Error("Could not reach host index.rubygems.org");
      }
      return { stdout: "" };
    };
    await expect(rb.runRubyUpgrade({ cwd: dir, packageName: "rails", dryRun: false })).rejects.toThrow();
    expect(readFileSync(path.join(dir, "Gemfile.lock"), "utf8")).toBe("rails (7.0.0)\n");
  });
});

describe("honest verification status", () => {
  const adapters = {
    python: {
      run: py.runPythonUpgrade,
      files: { "requirements.txt": "x==1.0.0\n" },
    },
    go: { run: go.runGoUpgrade, files: { "go.mod": "module app\n" } },
    ruby: { run: rb.runRubyUpgrade, files: { Gemfile: 'gem "x"\n' } },
  };
  const config = JSON.stringify({ testCommand: ["check-app"] });
  const auditLog = vi.fn();
  beforeEach(async () => {
    auditLog.mockReset();
    vi.spyOn(await import("./audit-log.js"), "emitAuditEvent").mockImplementation(auditLog);
  });

  it.each(Object.entries(adapters))("%s: --skip-tests is unverified, a green run is passed", async (_eco, a) => {
    const dir = project({ ...a.files, ".upshiftrc.json": config });
    await a.run({ cwd: dir, packageName: "x", toVersion: "1.2.0", dryRun: false, skipTests: true });
    expect(stdout).toContain("Verification: unverified (tests skipped with --skip-tests)");
    expect(stdout).not.toContain("Verification: passed");
    expect(auditLog.mock.lastCall?.[3]).toMatchObject({ outcome: "unverified" });

    await a.run({ cwd: dir, packageName: "x", toVersion: "1.2.0", dryRun: false });
    expect(calls).toContainEqual(["check-app"]);
    expect(stdout).toContain("Verification: passed");
    expect(auditLog.mock.lastCall?.[3]).toMatchObject({ outcome: "success" });
  });

  it("python: no test command is unverified", async () => {
    const dir = project(adapters.python.files);
    await py.runPythonUpgrade({ cwd: dir, packageName: "x", toVersion: "1.2.0", dryRun: false });
    expect(stdout).toContain("Verification: unverified (no test command configured)");
    expect(auditLog.mock.lastCall?.[3]).toMatchObject({ outcome: "unverified" });
  });
});
