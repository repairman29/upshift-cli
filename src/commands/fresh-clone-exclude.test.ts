/**
 * Fresh-clone regressions (#58) and --exclude / config exclusion (#59) through the real
 * `scan`, `debt` and `plan` commands. The package managers are mocked with output captured from
 * npm 10.9 and pnpm 10.28 in a clone with a lockfile and no node_modules.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { scanCommand } from "./scan.js";
import { debtCommand } from "./debt.js";
import { planCommand } from "./plan.js";
import { upgradeCommand } from "./upgrade.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";
import {
  OLIVE_NPM_LOCK,
  OLIVE_NPM_OUTDATED,
  OLIVE_PACKAGE_JSON,
  OLIVE_PNPM_LOCK,
  OLIVE_PNPM_OUTDATED,
} from "../lib/fresh-clone-fixtures.js";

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

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

async function cli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, args: string[]): Promise<number> {
  out = "";
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(["node", "upshift", ...args, "--cwd", dir]);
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

function freshClone(pm: "npm" | "pnpm", config?: unknown) {
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(OLIVE_PACKAGE_JSON, null, 2));
  if (pm === "npm") writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(OLIVE_NPM_LOCK));
  else writeFileSync(path.join(dir, "pnpm-lock.yaml"), OLIVE_PNPM_LOCK);
  if (config) writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(config));
  const outdated = pm === "npm" ? OLIVE_NPM_OUTDATED : OLIVE_PNPM_OUTDATED;
  run.mockImplementation(async (cmd, args) => {
    if (args[0] === "outdated") return { stdout: JSON.stringify(outdated), stderr: "", exitCode: 1 };
    if (args[0] === "audit") return { stdout: "", stderr: "", exitCode: 0 };
    throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-fresh-"));
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("#58 fresh clone (lockfile, no node_modules)", () => {
  describe.each(["npm", "pnpm"] as const)("%s", (pm) => {
    it("scan never prints `undefined` and says where the version came from", async () => {
      freshClone(pm);
      expect(await cli(scanCommand(), [])).toBe(0);
      expect(out).not.toContain("undefined");
      expect(out).toContain("- @stripe/stripe-js: 5.10.0 (from lockfile) -> 5.10.0 (latest 10.5.0)");
      expect(out).toContain("- lucide-react: 0.563.0 (from lockfile) -> 0.563.0 (latest 1.91.0)");
      expect(out).toContain("- web-push: 3.6.7 (from lockfile) -> 3.6.7 (latest 4.0.0)");
    });

    it("scan --json fills `current` and marks `currentSource`", async () => {
      freshClone(pm);
      expect(await cli(scanCommand(), ["--json"])).toBe(0);
      const stripe = json().outdated.find((e: { name: string }) => e.name === "@stripe/stripe-js");
      expect(stripe).toMatchObject({ current: "5.10.0", latest: "10.5.0", currentSource: "lockfile" });
      for (const e of json().outdated) expect(typeof e.current).toBe("string");
    });

    it("debt classifies the 5-major and 0→1 jumps as major, not patch", async () => {
      freshClone(pm);
      expect(await cli(debtCommand(), ["--json"])).toBe(0);
      const byName = Object.fromEntries(
        json().entries.map((e: { name: string; bumpType: string }) => [e.name, e.bumpType])
      );
      expect(byName["@stripe/stripe-js"]).toBe("major");
      expect(byName["lucide-react"]).toBe("major");
      expect(byName["web-push"]).toBe("major");
      expect(json().breakdown.patch).toBe(0);
    });

    it("plan classifies them as major too", async () => {
      freshClone(pm);
      expect(await cli(planCommand(), ["--json"])).toBe(0);
      const steps = json().steps as Array<{ name: string; current: string; upgradeType: string }>;
      const stripe = steps.find((s) => s.name === "@stripe/stripe-js");
      expect(stripe).toMatchObject({ current: "5.10.0", upgradeType: "major" });
      expect(steps.every((s) => s.current && s.current !== "undefined")).toBe(true);
    });
  });

  it("npm: packages listed only because they are not installed (locked at latest) are not debt", async () => {
    freshClone("npm");
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    expect(
      json()
        .entries.map((e: { name: string }) => e.name)
        .sort()
    ).toEqual(["@stripe/stripe-js", "lucide-react", "web-push"]);
    expect(json().breakdown).toEqual({ major: 3, minor: 0, patch: 0 });
  });

  it("debt human output shows the resolved version, not `undefined`", async () => {
    freshClone("npm");
    expect(await cli(debtCommand(), [])).toBe(0);
    expect(out).not.toContain("undefined");
    expect(out).toMatch(/@stripe\/stripe-js\s+5\.10\.0 \(from lockfile\) → 10\.5\.0/);
  });

  it("without any lockfile, falls back to the package.json range floor", async () => {
    freshClone("npm");
    rmSync(path.join(dir, "package-lock.json"));
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    const webPush = json().outdated.find((e: { name: string }) => e.name === "web-push");
    expect(webPush).toMatchObject({ current: "3.6.7", currentSource: "package.json" });
  });
});

describe("#84 uninstalled peerDependencies (no lockfile, no node_modules)", () => {
  function peerLibrary() {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "lib", version: "1.0.0", peerDependencies: { react: ">=18", vue: "^2.7.0", chalk: "*" } })
    );
    const outdated = {
      react: { latest: "19.3.1", dependent: "lib" },
      vue: { wanted: "2.7.16", latest: "3.5.0", dependent: "lib" },
      chalk: { latest: "6.0.1", dependent: "lib" },
    };
    run.mockImplementation(async (_cmd, args) => ({
      stdout: args[0] === "outdated" ? JSON.stringify(outdated) : "",
      stderr: "",
      exitCode: args[0] === "outdated" ? 1 : 0,
    }));
  }
  const versions = (list: Array<{ name: string; current: unknown }>) => list.map((e) => [e.name, e.current]);
  const expected = [
    ["react", "18.0.0"],
    ["vue", "2.7.16"],
  ];

  it("scan --json reports a real current version", async () => {
    peerLibrary();
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    expect(versions(json().outdated)).toEqual(expected);
  });

  it("debt --json reports a real current version", async () => {
    peerLibrary();
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    expect(versions(json().entries)).toEqual(expected);
  });
});

describe("#59 exclusion on scan and plan", () => {
  it("scan --exclude (repeatable, comma-separated, globs) removes packages and lists them", async () => {
    freshClone("pnpm");
    expect(
      await cli(scanCommand(), ["--json", "--exclude", "typescript,eslint", "--exclude", "@typescript-eslint/*"])
    ).toBe(0);
    expect(
      json()
        .outdated.map((e: { name: string }) => e.name)
        .sort()
    ).toEqual(["@stripe/stripe-js", "lucide-react", "web-push"]);
    expect(json().excluded).toEqual([
      { name: "@typescript-eslint/parser", pattern: "@typescript-eslint/*" },
      { name: "eslint", pattern: "eslint" },
      { name: "typescript", pattern: "typescript" },
    ]);
  });

  it("scan honours .upshiftrc.json exclude, ignore and scan.exclude", async () => {
    freshClone("pnpm", { exclude: ["typescript"], ignore: ["eslint"], scan: { exclude: ["@stripe/*"] } });
    expect(await cli(scanCommand(), [])).toBe(0);
    expect(out).not.toMatch(/^- (typescript|eslint|@stripe\/stripe-js):/m);
    expect(out).toContain("Skipped 3 excluded packages: @stripe/stripe-js (@stripe/*), eslint, typescript");
  });

  it("scan --json has no `excluded` key when nothing is excluded (schema unchanged)", async () => {
    freshClone("pnpm");
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    expect(json()).not.toHaveProperty("excluded");
  });

  it("plan --exclude and config exclude leave packages out of the plan", async () => {
    freshClone("pnpm", { ignore: ["@typescript-eslint/*"] });
    expect(await cli(planCommand(), ["--json", "--exclude", "typescript", "--exclude", "eslint"])).toBe(0);
    const names = json().steps.map((s: { name: string }) => s.name);
    expect(names).not.toContain("typescript");
    expect(names).not.toContain("eslint");
    expect(names).not.toContain("@typescript-eslint/parser");
    expect(names).toContain("web-push");
    expect(
      json()
        .excluded.map((e: { name: string }) => e.name)
        .sort()
    ).toEqual(["@typescript-eslint/parser", "eslint", "typescript"]);
  });

  it("plan with everything excluded keeps the empty-plan JSON shape", async () => {
    freshClone("pnpm");
    expect(await cli(planCommand(), ["--json", "--exclude", "*"])).toBe(0);
    expect(json()).toMatchObject({ steps: [], message: "No outdated packages" });
    expect(json().excluded).toHaveLength(6);
  });
});

describe("#59 upgrade <package> --exclude", () => {
  it("is refused: --exclude only applies to batch mode", async () => {
    freshClone("npm");
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
    expect(await cli(upgradeCommand(), ["typescript", "--exclude", "eslint"])).toBe(1);
    expect(errors.join("\n")).toMatch(/--exclude only apply to batch mode/);
    expect(run).not.toHaveBeenCalled();
  });
});
