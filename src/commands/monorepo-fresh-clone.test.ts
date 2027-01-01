/**
 * Cold monorepo clones (workspace packages + root lockfile, no node_modules) through the real
 * `scan`, `debt`, `plan` and batch `upgrade` code paths, for Yarn Berry and pnpm workspaces.
 *
 * Yarn Berry has no `yarn outdated`; before this suite, `scan` failed with "no error output",
 * `debt` reported "No upgrade debt" and batch upgrade "All dependencies are up to date!".
 * The registry is mocked (BERRY_REGISTRY); pnpm output was captured from pnpm 10.28.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { scanCommand } from "./scan.js";
import { debtCommand } from "./debt.js";
import { planCommand } from "./plan.js";
import { prDescriptionCommand } from "./pr-description.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";
import { runBatchUpgrade } from "../lib/batch-upgrade.js";
import {
  BERRY_REGISTRY,
  BERRY_WS,
  BERRY_WS_LOCK,
  PNPM_WS,
  PNPM_WS_LOCK,
  PNPM_WS_OUTDATED,
} from "../lib/monorepo-fixtures.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});
// plan's risk check would query the npm registry; the bump kind is what is under test.
vi.mock("../lib/explain.js", async (orig) => ({
  ...(await orig<typeof import("../lib/explain.js")>()),
  assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })),
}));

const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let errors: string;

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

const write = (rel: string, content: unknown) => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
};

async function cli(
  cmd: { parseAsync: (argv: string[]) => Promise<unknown> },
  args: string[],
  rel = ""
): Promise<number> {
  out = "";
  errors = "";
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(["node", "upshift", ...args, "--cwd", path.join(dir, rel)]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  } finally {
    process.exitCode = undefined;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions inspect arbitrary report shapes
const json = (): any => JSON.parse(out);
const rows = (list: Array<{ name: string; current: string; latest: string }>) =>
  list.map((e) => `${e.name} ${e.current} -> ${e.latest}`);

function mockRegistry(registry: Record<string, { latest: string; versions: string[] }> = BERRY_REGISTRY) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const name = decodeURIComponent(String(input).replace(/^https?:\/\/[^/]+\//, ""));
    const doc = registry[name];
    if (!doc) return new Response("not found", { status: 404, statusText: "Not Found" });
    const versions = Object.fromEntries(doc.versions.map((v) => [v, { name, version: v }]));
    return new Response(JSON.stringify({ name, "dist-tags": { latest: doc.latest }, versions }), { status: 200 });
  });
}

function berryClone(config?: unknown) {
  write("package.json", BERRY_WS.root);
  write("packages/web/package.json", BERRY_WS.web);
  write("packages/api/package.json", BERRY_WS.api);
  write("yarn.lock", BERRY_WS_LOCK);
  if (config) write(".upshiftrc.json", config);
  mockRegistry();
  // Real Yarn 4 output for `yarn outdated --json` and `yarn audit --json`: a usage error on stdout.
  run.mockImplementation(async (cmd, args) => {
    if (cmd === "yarn" && (args[0] === "outdated" || args[0] === "audit")) {
      return { stdout: `Usage Error: Couldn't find a script named "${args[0]}".`, stderr: "", exitCode: 1 };
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
  });
}

function pnpmClone(config?: unknown) {
  write("package.json", PNPM_WS.root);
  write("pnpm-workspace.yaml", PNPM_WS.workspaceYaml);
  write("packages/web/package.json", PNPM_WS.web);
  write("packages/api/package.json", PNPM_WS.api);
  write("packages/ui/package.json", PNPM_WS.ui);
  write("pnpm-lock.yaml", PNPM_WS_LOCK);
  if (config) write(".upshiftrc.json", config);
  run.mockImplementation(async (cmd, args, cwd) => {
    if (cmd === "pnpm" && args[0] === "outdated") {
      const key = path.basename(String(cwd)) as "web" | "api";
      const outdated = path.resolve(String(cwd)) === path.resolve(dir) ? PNPM_WS_OUTDATED.root : PNPM_WS_OUTDATED[key];
      return { stdout: JSON.stringify(outdated ?? {}), stderr: "", exitCode: 1 };
    }
    if (cmd === "pnpm" && args[0] === "audit") return { stdout: "", stderr: "", exitCode: 0 };
    throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-monorepo-"));
  out = "";
  errors = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors += a.join(" ") + "\n";
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("Yarn Berry workspace, cold clone", () => {
  it("scan --json works per workspace without running `yarn outdated`", async () => {
    berryClone();
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    // ms ^2.0.0 is locked at 2.1.3 (= latest): not outdated. `api` is workspace:*: never listed.
    expect(rows(json().outdated)).toEqual(["lodash-legacy 3.10.1 -> 4.18.1", "react 18.3.1 -> 19.3.1"]);
    expect(json().outdated.every((e: { currentSource?: string }) => e.currentSource === "lockfile")).toBe(true);
    // Berry has no `yarn audit`: unavailable, not a false "0 vulnerabilities".
    expect(json().vulnerabilities).toBeNull();

    expect(await cli(scanCommand(), ["--json"], "packages/api")).toBe(0);
    expect(rows(json().outdated)).toEqual(["@stripe/stripe-js 5.10.0 -> 10.5.0", "ms 2.0.0 -> 2.1.3"]);

    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    expect(rows(json().outdated)).toEqual([
      "@typescript-eslint/parser 7.18.0 -> 8.75.0",
      "eslint 8.57.1 -> 10.17.0",
      "typescript 5.4.5 -> 7.0.2",
    ]);
    expect(run.mock.calls.filter(([cmd, args]) => cmd === "yarn" && args[0] === "outdated")).toEqual([]);
  });

  it("debt classifies from the lockfile (previously: 'No upgrade debt')", async () => {
    berryClone();
    expect(await cli(debtCommand(), ["--json"], "packages/api")).toBe(0);
    expect(json().entries.map((e: { name: string; bumpType: string }) => [e.name, e.bumpType])).toEqual([
      ["@stripe/stripe-js", "major"],
      ["ms", "minor"],
    ]);
    expect(json().breakdown).toEqual({ major: 1, minor: 1, patch: 0 });
  });

  it("debt and pr-description fail loudly when the registry is unreachable", async () => {
    berryClone();
    mockRegistry({});
    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("OUTDATED_FAILED");
    expect(out).not.toContain("totalPackages");

    expect(await cli(debtCommand(), [], "packages/web")).toBe(1);
    expect(out).not.toContain("No upgrade debt");
    expect(errors).toMatch(/did not answer for any package/);

    expect(await cli(prDescriptionCommand(), [], "packages/web")).toBe(1);
    expect(out).not.toContain("No outdated dependencies found");
  });

  it("--exclude and the workspace root's .upshiftrc.json apply in a workspace package", async () => {
    berryClone({ exclude: ["react"] });
    expect(await cli(scanCommand(), ["--json", "--exclude", "lodash-*"], "packages/web")).toBe(0);
    expect(json().outdated).toEqual([]);
    expect(json().excluded).toEqual([
      { name: "lodash-legacy", pattern: "lodash-*" },
      { name: "react", pattern: "react" },
    ]);

    // A package's own config file replaces the root's.
    write("packages/web/.upshiftrc.json", { ignore: ["lodash-legacy"] });
    clearConfigCache();
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["react 18.3.1 -> 19.3.1"]);
  });

  it("plan in a workspace package uses lockfile versions and honours exclude", async () => {
    berryClone();
    expect(await cli(planCommand(), ["--json"], "packages/api")).toBe(0);
    expect(json().steps.map((st: { name: string; upgradeType: string }) => [st.name, st.upgradeType])).toEqual(
      expect.arrayContaining([
        ["@stripe/stripe-js", "major"],
        ["ms", "minor"],
      ])
    );
    expect(json().steps).toHaveLength(2);

    expect(await cli(planCommand(), ["--json", "--exclude", "ms"], "packages/api")).toBe(0);
    expect(json().steps.map((st: { name: string }) => st.name)).toEqual(["@stripe/stripe-js"]);
    expect(json().excluded).toEqual([{ name: "ms", pattern: "ms" }]);
  });

  it("batch upgrade finds work instead of 'All dependencies are up to date!'", async () => {
    berryClone({ exclude: ["@stripe/*"] });
    const report = await runBatchUpgrade({ cwd: path.join(dir, "packages/api"), mode: "all", dryRun: true });
    expect(report.planned.map((p) => `${p.name} ${p.from} -> ${p.to}`)).toEqual(["ms 2.0.0 -> 2.1.3"]);
    expect(report.excluded).toEqual([{ name: "@stripe/stripe-js", pattern: "@stripe/*" }]);
  });
});

describe("pnpm workspace with a catalog, cold clone", () => {
  it("scan fills current per importer, resolves catalog: and drops phantom entries", async () => {
    pnpmClone();
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual([
      "ms 2.0.0 -> 2.1.3",
      "react 18.3.1 -> 19.3.1",
      "lucide-react 0.563.0 -> 1.91.0",
    ]);
    expect(out).not.toContain("undefined");

    expect(await cli(scanCommand(), ["--json"], "packages/api")).toBe(0);
    // react is listed by pnpm (no node_modules) but locked at 19.3.1 = latest.
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "web-push 3.6.7 -> 4.0.0"]);
  });

  it("debt classifies majors in each workspace (0.x -> 1.x and 18 -> 19 are major)", async () => {
    pnpmClone();
    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(0);
    expect(json().entries.map((e: { name: string; bumpType: string }) => [e.name, e.bumpType])).toEqual([
      ["ms", "minor"],
      ["react", "major"],
      ["lucide-react", "major"],
    ]);
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    expect(json().breakdown).toEqual({ major: 3, minor: 0, patch: 0 });
  });

  it("root config exclude (globs) applies to workspace packages; scan.exclude only to scan", async () => {
    pnpmClone({ exclude: ["lucide-*"], scan: { exclude: ["ms"] } });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["react 18.3.1 -> 19.3.1"]);
    expect(json().excluded.map((e: { name: string }) => e.name)).toEqual(["ms", "lucide-react"]);

    expect(await cli(planCommand(), ["--json"], "packages/web")).toBe(0);
    // scan.exclude doesn't apply to plan: ms stays in; the top-level exclude does.
    // Safest-first ordering places minor (ms) before major (react).
    expect(json().steps.map((st: { name: string }) => st.name)).toEqual(["ms", "react"]);
    expect(json().excluded).toEqual([{ name: "lucide-react", pattern: "lucide-*" }]);
  });
});
