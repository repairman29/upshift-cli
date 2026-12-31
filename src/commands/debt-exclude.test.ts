/**
 * `upshift debt --exclude` and config exclusion: debt uses the same patterns as `plan` and batch
 * `upgrade` (config `exclude` + `ignore`, plus `--exclude`; not `scan.exclude`), so the debt total
 * matches what the weekly upgrade job is actually allowed to touch.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { debtCommand } from "./debt.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let warnings: string[];

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

/** react 18→19 (major, codemod: 3h), eslint 8→9 (major, codemod: 3h), @types/node minor (1h), ms patch (0.25h). */
const OUTDATED = {
  react: { current: "18.3.1", wanted: "18.3.1", latest: "19.3.1", type: "dependencies" },
  eslint: { current: "8.57.1", wanted: "8.57.1", latest: "9.39.0", type: "devDependencies" },
  "@types/node": { current: "20.1.0", wanted: "20.19.0", latest: "20.19.0", type: "devDependencies" },
  ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
};

function project(config?: unknown, rel = "") {
  const base = path.join(dir, rel);
  mkdirSync(base, { recursive: true });
  writeFileSync(
    path.join(base, "package.json"),
    JSON.stringify({
      name: "app",
      dependencies: { react: "^18.2.0", ms: "^2.1.2" },
      devDependencies: { eslint: "^8.57.0", "@types/node": "^20.1.0" },
    })
  );
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  if (config) writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(config));
  run.mockImplementation(async (_cmd, args) => {
    if (args[0] === "outdated") return { stdout: JSON.stringify(OUTDATED), stderr: "", exitCode: 1 };
    throw new Error(`unexpected command: ${args.join(" ")}`);
  });
}

async function debt(args: string[], rel = ""): Promise<number> {
  out = "";
  process.exitCode = undefined;
  try {
    await debtCommand().parseAsync(["node", "upshift", ...args, "--cwd", path.join(dir, rel)]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  } finally {
    process.exitCode = undefined;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions inspect the JSON document
const json = (): any => JSON.parse(out);
const names = () => json().entries.map((e: { name: string }) => e.name);

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-debt-exclude-"));
  warnings = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warnings.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("debt for packages installed ahead of `latest`", () => {
  it("counts no debt for them", async () => {
    project();
    const vite = { current: "9.0.0", wanted: "9.0.0", latest: "8.4.6", type: "devDependencies" };
    run.mockResolvedValue({ stdout: JSON.stringify({ vite, ms: OUTDATED.ms }), stderr: "", exitCode: 1 });
    expect(await debt(["--json"])).toBe(0);
    expect(names()).toEqual(["ms"]);
    expect(json().breakdown).toEqual({ major: 0, minor: 0, patch: 1 });
  });
});

describe("debt --exclude", () => {
  it("without exclusions counts everything and has no `excluded` key", async () => {
    project();
    expect(await debt(["--json"])).toBe(0);
    expect(names()).toEqual(["react", "eslint", "@types/node", "ms"]);
    expect(json().totalHours).toBe(3 + 3 + 1 + 0.25);
    expect(json()).not.toHaveProperty("excluded");
  });

  it("drops exact names and globs, and recomputes totals, cost and breakdown", async () => {
    project();
    expect(await debt(["--json", "--hourly-rate", "100", "--exclude", "eslint", "--exclude", "@types/*"])).toBe(0);
    expect(names()).toEqual(["react", "ms"]);
    expect(json()).toMatchObject({
      totalPackages: 2,
      totalHours: 3.25,
      totalCostUsd: 325,
      breakdown: { major: 1, minor: 0, patch: 1 },
      excluded: [
        { name: "eslint", pattern: "eslint" },
        { name: "@types/node", pattern: "@types/*" },
      ],
    });
  });

  it("accepts comma-separated values and bare scopes", async () => {
    project();
    expect(await debt(["--json", "--exclude", "eslint,ms", "--exclude", "@types"])).toBe(0);
    expect(names()).toEqual(["react"]);
    expect(json().excluded.map((e: { pattern: string }) => e.pattern)).toEqual(["eslint", "@types", "ms"]);
  });

  it("honours .upshiftrc.json exclude and ignore, but not scan.exclude", async () => {
    project({ exclude: ["eslint"], ignore: ["@types/*"], scan: { exclude: ["react"] } });
    expect(await debt(["--json"])).toBe(0);
    expect(names()).toEqual(["react", "ms"]);
    expect(json().excluded.map((e: { name: string }) => e.name)).toEqual(["eslint", "@types/node"]);
  });

  it("adds --exclude to the config patterns", async () => {
    project({ exclude: ["eslint"] });
    expect(await debt(["--json", "--exclude", "react"])).toBe(0);
    expect(names()).toEqual(["@types/node", "ms"]);
  });

  it("with everything excluded keeps the zero schema, lists the exclusions and exits 0", async () => {
    project();
    expect(await debt(["--json", "--exclude", "*"])).toBe(0);
    expect(json()).toEqual({
      totalPackages: 0,
      totalHours: 0,
      totalCostUsd: 0,
      hourlyRate: 150,
      breakdown: { major: 0, minor: 0, patch: 0 },
      entries: [],
      excluded: ["react", "eslint", "@types/node", "ms"].map((name) => ({ name, pattern: "*" })),
    });
  });

  it("human output: excluded packages are listed, never silently dropped", async () => {
    project();
    expect(await debt(["--exclude", "eslint", "--exclude", "@types/*"])).toBe(0);
    expect(out).toContain("Skipped 2 excluded packages: eslint, @types/node (@types/*)");
    expect(out).not.toMatch(/eslint\s+8\.57\.1/);

    expect(await debt(["--exclude", "*"])).toBe(0);
    expect(out).toContain("No upgrade debt outside your excluded packages.");
    expect(out).not.toContain("all dependencies current");
    expect(out).toContain("Skipped 4 excluded packages");
  });

  it("uses the workspace root's config in a workspace package without its own", async () => {
    project({ exclude: ["react", "eslint"] });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
    project(undefined, "packages/web");
    // Installed: npm links the workspace package into the root's node_modules (without that link
    // `npm outdated` prints {} and upshift asks the registry instead; see npm-workspace.test.ts).
    mkdirSync(path.join(dir, "node_modules"));
    symlinkSync(path.join(dir, "packages/web"), path.join(dir, "node_modules/app"), "dir");
    expect(await debt(["--json"], "packages/web")).toBe(0);
    expect(names()).toEqual(["@types/node", "ms"]);
  });

  it("warns about unsupported negation instead of silently ignoring it", async () => {
    project();
    expect(await debt(["--json", "--exclude", "!react"])).toBe(0);
    expect(names()).toHaveLength(4);
    expect(warnings.join("\n")).toContain('"!react" matches nothing');
    // The warning goes to stderr (console.warn), so stdout is still one JSON document.
    expect(() => JSON.parse(out)).not.toThrow();
  });
});
