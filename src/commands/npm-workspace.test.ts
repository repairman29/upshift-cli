/**
 * npm workspaces through the real `scan`, `debt`, `plan` and `workspaces` code paths.
 *
 * Before this suite (all with exit 0):
 * - a cold clone (no node_modules, with or without package-lock.json) scanned as "up to date" at
 *   the root and in every workspace package, because `npm outdated --json` prints `{}` there;
 * - once installed, a sibling workspace dependency (`"ui": "^1.0.0"`, linked by npm) was reported as
 *   a *major* upgrade to the unrelated registry package "ui" (1.0.0 -> 0.2.5, a downgrade), and
 *   `plan` scheduled it first;
 * - a malformed pnpm-workspace.yaml silently became a workspace with no packages.
 * The registry is mocked; npm output was captured from npm 10.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { scanCommand } from "./scan.js";
import { debtCommand } from "./debt.js";
import { planCommand } from "./plan.js";
import { workspacesCommand } from "./workspaces.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";
import { NPM_WS, NPM_WS_LOCK, NPM_WS_REGISTRY, NPM_WS_WEB_OUTDATED_INSTALLED } from "../lib/monorepo-fixtures.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});
vi.mock("../lib/explain.js", async (orig) => ({
  ...(await orig<typeof import("../lib/explain.js")>()),
  assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })),
}));

const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let errors: string;
let fetched: string[];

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

function mockRegistry(registry: Record<string, { latest: string; versions: string[] }> = NPM_WS_REGISTRY) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    fetched.push(String(input));
    const name = decodeURIComponent(String(input).replace(/^https?:\/\/[^/]+\//, ""));
    const doc = registry[name];
    if (!doc) return new Response("not found", { status: 404, statusText: "Not Found" });
    const versions = Object.fromEntries(doc.versions.map((v) => [v, { name, version: v }]));
    return new Response(JSON.stringify({ name, "dist-tags": { latest: doc.latest }, versions }), { status: 200 });
  });
}

/** npm 10 behaviour: `{}` until installed; `installedOutdated` per directory afterwards. */
function npmMock(installedOutdated: Record<string, unknown> = {}) {
  run.mockImplementation(async (cmd, args, cwd) => {
    if (cmd === "npm" && args[0] === "outdated") {
      const rel = path.relative(dir, String(cwd)) || ".";
      return { stdout: JSON.stringify(installedOutdated[rel] ?? {}), stderr: "", exitCode: 1 };
    }
    if (cmd === "npm" && args[0] === "audit") {
      return {
        stdout: JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: {} } }),
        stderr: "",
        exitCode: 0,
      };
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
  });
}

function npmClone(opts: { lock?: boolean; web?: unknown } = {}) {
  write("package.json", NPM_WS.root);
  write("packages/web/package.json", opts.web ?? NPM_WS.web);
  write("packages/ui/package.json", NPM_WS.ui);
  if (opts.lock !== false) write("package-lock.json", NPM_WS_LOCK);
  mockRegistry();
  npmMock();
}

/** What `npm install` leaves behind that matters here: node_modules with links to each workspace. */
function install() {
  mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  symlinkSync(path.join(dir, "packages/web"), path.join(dir, "node_modules/web"), "dir");
  symlinkSync(path.join(dir, "packages/ui"), path.join(dir, "node_modules/ui"), "dir");
}

const npmOutdatedCalls = () => run.mock.calls.filter(([cmd, args]) => cmd === "npm" && args[0] === "outdated");

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-npm-ws-"));
  out = "";
  errors = "";
  fetched = [];
  vi.stubEnv("npm_config_registry", "");
  vi.stubEnv("NPM_CONFIG_REGISTRY", "");
  vi.stubEnv("HOME", dir);
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    errors += String(c);
    return true;
  });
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
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("npm workspace, cold clone (package-lock.json, no node_modules)", () => {
  it("scan --json reports a workspace package's outdated deps (previously: {} -> 'up to date')", async () => {
    npmClone();
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    // `ui` is the linked sibling workspace: never compared with the registry's "ui".
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "react 18.3.1 -> 19.3.1"]);
    expect(json().outdated.every((e: { currentSource?: string }) => e.currentSource === "lockfile")).toBe(true);
    expect(fetched.some((u) => u.endsWith("/ui"))).toBe(false);
    expect(npmOutdatedCalls()).toEqual([]);
  });

  it("scan --json at the workspace root covers the root's own dependencies", async () => {
    npmClone();
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    expect(rows(json().outdated)).toEqual(["typescript 5.4.5 -> 7.0.2"]);
  });

  it("drops dependencies already locked at latest (ui's ms ^2.0.0 -> 2.1.3)", async () => {
    npmClone();
    expect(await cli(scanCommand(), ["--json"], "packages/ui")).toBe(0);
    expect(json().outdated).toEqual([]);
  });

  it("works without any lockfile (current from the declared range)", async () => {
    npmClone({ lock: false });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "react 18.3.1 -> 19.3.1"]);
    expect(json().outdated.every((e: { currentSource?: string }) => e.currentSource === "package.json")).toBe(true);
  });

  it("skips `workspace:*` deps, which npm itself cannot install", async () => {
    npmClone({ lock: false, web: { ...NPM_WS.web, dependencies: { ...NPM_WS.web.dependencies, ui: "workspace:*" } } });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "react 18.3.1 -> 19.3.1"]);
    expect(fetched.some((u) => u.endsWith("/ui"))).toBe(false);
  });

  it("debt and plan see the same packages (previously: 'No upgrade debt' / 'No outdated packages')", async () => {
    npmClone();
    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(0);
    expect(json().entries.map((e: { name: string; bumpType: string }) => [e.name, e.bumpType])).toEqual([
      ["ms", "minor"],
      ["react", "major"],
    ]);

    expect(await cli(planCommand(), ["--json"], "packages/web")).toBe(0);
    expect(
      json()
        .steps.map((s: { name: string }) => s.name)
        .sort()
    ).toEqual(["ms", "react"]);
  });

  it("fails loudly instead of reporting 'up to date' when the registry is unreachable", async () => {
    npmClone();
    mockRegistry({});
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("OUTDATED_FAILED");
    expect(json().error.message).toMatch(/^npm outdated check failed .* did not answer for any package/);

    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("OUTDATED_FAILED");
  });

  it("uses the registry from .npmrc", async () => {
    npmClone();
    write(".npmrc", "registry=https://npm.example.test/\n");
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.every((u) => u.startsWith("https://npm.example.test/"))).toBe(true);
    expect(errors).not.toMatch(/skipped \d+ package/);
  });
});

describe("npm workspace, installed", () => {
  it("uses `npm outdated` but drops the linked sibling (previously: ui 1.0.0 -> 0.2.5 as a major upgrade)", async () => {
    npmClone();
    install();
    npmMock({ "packages/web": NPM_WS_WEB_OUTDATED_INSTALLED });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "react 18.3.1 -> 19.3.1"]);
    expect(npmOutdatedCalls()).toHaveLength(1);
    expect(fetched).toEqual([]);

    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(0);
    expect(json().breakdown).toEqual({ major: 1, minor: 1, patch: 0 });

    expect(await cli(planCommand(), ["--json"], "packages/web")).toBe(0);
    expect(json().steps.map((s: { name: string }) => s.name)).not.toContain("ui");
  });

  it("keeps a same-named registry package when the range does not match the workspace", async () => {
    npmClone({ web: { ...NPM_WS.web, dependencies: { ...NPM_WS.web.dependencies, ui: "^0.2.4" } } });
    install();
    npmMock({
      "packages/web": {
        ...NPM_WS_WEB_OUTDATED_INSTALLED,
        ui: { current: "0.2.4", wanted: "0.2.5", latest: "0.2.5", dependent: "web" },
      },
    });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toContain("ui 0.2.4 -> 0.2.5");
  });

  it("names a broken sibling package.json when npm fails because of it", async () => {
    npmClone();
    install();
    write("packages/broken/package.json", '{"name": "broken",');
    run.mockImplementation(async (cmd, args) => {
      if (cmd === "npm" && args[0] === "outdated") {
        return {
          stdout: "",
          stderr: "npm error Exit prior to config file resolving\nnpm error cause\n",
          exitCode: 1,
        };
      }
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
    });
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("OUTDATED_FAILED");
    expect(json().error.message).toContain(path.join(dir, "packages/broken"));
  });
});

describe("malformed workspace config", () => {
  it("workspaces --json fails on a half-quoted pnpm-workspace.yaml (previously: 0 workspaces, exit 0)", async () => {
    write("package.json", { name: "root", private: true });
    write("pnpm-workspace.yaml", 'packages:\n  - "packages/*\n');
    write("packages/web/package.json", { name: "web", version: "1.0.0" });
    run.mockImplementation(async () => ({ stdout: "{}", stderr: "", exitCode: 0 }));
    expect(await cli(workspacesCommand(), ["--json"])).toBe(1);
    expect(json().error.code).toBe("INVALID_MONOREPO_CONFIG");
    expect(json().error.message).toMatch(/pnpm-workspace\.yaml: invalid YAML on line 2: unterminated quoted string/);
  });

  it("a malformed workspace package.json is an INVALID_PACKAGE_JSON error for that package", async () => {
    npmClone();
    write("packages/web/package.json", '{"name": "web", "dependencies": {');
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("INVALID_PACKAGE_JSON");
    expect(await cli(debtCommand(), ["--json"], "packages/web")).toBe(1);
    expect(json().error.code).toBe("INVALID_PACKAGE_JSON");
  });

  it("a malformed package-lock.json falls back to declared ranges instead of failing or going quiet", async () => {
    npmClone();
    write("package-lock.json", "{ not json");
    expect(await cli(scanCommand(), ["--json"], "packages/web")).toBe(0);
    expect(rows(json().outdated)).toEqual(["ms 2.0.0 -> 2.1.3", "react 18.3.1 -> 19.3.1"]);
    expect(json().outdated.every((e: { currentSource?: string }) => e.currentSource === "package.json")).toBe(true);
  });
});
