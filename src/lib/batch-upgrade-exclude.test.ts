/**
 * #59: `upgrade --all-minor/--all-patch/--all` must skip excluded packages BEFORE anything is
 * backed up or installed, report them, and leave their package.json entries untouched.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runBatchUpgrade } from "./batch-upgrade.js";
import { runCommand } from "./exec.js";
import { clearConfigCache } from "./config.js";
import { stubRegistry } from "./registry-fixtures.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const run = vi.mocked(runCommand);
let dir: string;
let out: string;

/** The weekly-upgrade scenario from the issue: linters/compilers must not move unattended. */
const initialPkg = {
  name: "app",
  scripts: { test: "vitest run" },
  dependencies: { next: "16.1.0", "web-push": "^3.6.0" },
  devDependencies: {
    eslint: "^9.10.0",
    "eslint-config-next": "16.1.0",
    "@typescript-eslint/parser": "^8.1.0",
    "@typescript-eslint/eslint-plugin": "^8.1.0",
    typescript: "~5.6.2",
  },
};
const outdated = {
  next: { current: "16.1.0", wanted: "16.1.0", latest: "16.5.1", type: "dependencies" },
  "web-push": { current: "3.6.0", wanted: "3.6.7", latest: "3.6.7", type: "dependencies" },
  eslint: { current: "9.10.0", wanted: "9.39.0", latest: "9.39.0", type: "devDependencies" },
  "eslint-config-next": { current: "16.1.0", wanted: "16.1.0", latest: "16.5.1", type: "devDependencies" },
  "@typescript-eslint/parser": { current: "8.1.0", wanted: "8.46.0", latest: "8.46.0", type: "devDependencies" },
  "@typescript-eslint/eslint-plugin": {
    current: "8.1.0",
    wanted: "8.46.0",
    latest: "8.46.0",
    type: "devDependencies",
  },
  typescript: { current: "5.6.2", wanted: "5.6.3", latest: "5.9.3", type: "devDependencies" },
};

const readPkg = () => JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
const installed = () =>
  run.mock.calls.filter(([, args]) => args[0] === "install" && args.length > 1).map(([, args]) => args[1]);

beforeEach(() => {
  vi.clearAllMocks();
  stubRegistry(Object.fromEntries(Object.entries(outdated).map(([name, o]) => [name, o.latest])));
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-batch-exclude-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(initialPkg, null, 2));
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});

  run.mockImplementation(async (_cmd, args) => {
    if (args[0] === "outdated") return { stdout: JSON.stringify(outdated), stderr: "", exitCode: 1 };
    if (args[0] === "install" && args[1]) {
      // npm install name@version: rewrite the declared version like npm would.
      const spec = args[1];
      const at = spec.lastIndexOf("@");
      const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
      const pkg = readPkg();
      const field = pkg.dependencies?.[name] !== undefined ? "dependencies" : "devDependencies";
      pkg[field][name] = version;
      writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("runBatchUpgrade exclusion", () => {
  it("--exclude: exact names and scoped globs are never installed and stay as declared", async () => {
    const report = await runBatchUpgrade({
      cwd: dir,
      mode: "minor",
      yes: true,
      skipTests: true,
      exclude: ["typescript", "eslint", "eslint-config-next", "@typescript-eslint/*"],
    });

    expect(installed().sort()).toEqual(["next@16.5.1", "web-push@3.6.7"]);
    expect(report.upgraded.map((u) => u.name).sort()).toEqual(["next", "web-push"]);
    expect(report.excluded).toEqual([
      { name: "eslint", pattern: "eslint" },
      { name: "eslint-config-next", pattern: "eslint-config-next" },
      { name: "@typescript-eslint/parser", pattern: "@typescript-eslint/*" },
      { name: "@typescript-eslint/eslint-plugin", pattern: "@typescript-eslint/*" },
      { name: "typescript", pattern: "typescript" },
    ]);
    expect(readPkg().devDependencies).toEqual(initialPkg.devDependencies);
    expect(out).toContain("Skipped 5 excluded packages:");
  });

  it(".upshiftrc.json `exclude` and `ignore` apply without any flag (the CI workflow case)", async () => {
    writeFileSync(
      path.join(dir, ".upshiftrc.json"),
      JSON.stringify({ exclude: ["typescript", "eslint*"], ignore: ["@typescript-eslint/*"] })
    );
    const report = await runBatchUpgrade({ cwd: dir, mode: "patch", yes: true, skipTests: true });
    // patch mode: only web-push (3.6.0 → 3.6.7) and typescript (5.6.2 → 5.6.3) qualify; typescript is excluded.
    expect(installed()).toEqual(["web-push@3.6.7"]);
    expect(report.excluded?.map((e) => e.name)).toEqual([
      "eslint",
      "eslint-config-next",
      "@typescript-eslint/parser",
      "@typescript-eslint/eslint-plugin",
      "typescript",
    ]);
    expect(readPkg().devDependencies.typescript).toBe("~5.6.2");
  });

  it("dry-run plans without the excluded packages", async () => {
    const report = await runBatchUpgrade({ cwd: dir, mode: "all", dryRun: true, exclude: ["next", "*eslint*"] });
    expect(report.planned.map((p) => p.name)).toEqual(["web-push", "typescript"]);
    expect(installed()).toEqual([]);
  });

  it("when everything is excluded nothing is backed up or installed", async () => {
    const report = await runBatchUpgrade({ cwd: dir, mode: "all", yes: true, exclude: ["*"] });
    expect(report.planned).toEqual([]);
    expect(report.excluded).toHaveLength(Object.keys(outdated).length);
    expect(installed()).toEqual([]);
    expect(out).not.toContain("Backup created");
    expect(readPkg()).toEqual(initialPkg);
  });

  it("the report always carries `excluded` (empty when nothing matched)", async () => {
    const report = await runBatchUpgrade({ cwd: dir, mode: "minor", dryRun: true });
    expect(report.excluded).toEqual([]);
  });
});
