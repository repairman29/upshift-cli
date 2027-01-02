/**
 * --isolate with packages that only work together. The fake npm below refuses an install that breaks a
 * peer range, as npm does (ERESOLVE), so react and react-dom used to fail one after the other.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import semver from "semver";
import { runBatchUpgrade, type BatchReport } from "./batch-upgrade.js";
import { clearConfigCache } from "./config.js";
import { runCommand } from "./exec.js";
import { installPackagesTogether } from "./package-manager.js";
import { stubRegistry, type FakePackage } from "./registry-fixtures.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const REGISTRY: Record<string, FakePackage> = {
  react: { latest: "19.3.1", versions: { "18.3.1": {} } },
  "react-dom": {
    latest: "19.3.1",
    versions: {
      "18.3.1": { peerDependencies: { react: "^18.3.1" } },
      "19.3.1": { peerDependencies: { react: "^19.3.1" } },
    },
  },
  "@types/react": { latest: "19.2.0", versions: { "18.3.3": {} } },
  lodash: { latest: "4.18.1", versions: { "4.17.21": {} } },
};
const ORIGINAL = {
  name: "app",
  scripts: { test: "fake" },
  dependencies: { lodash: "^4.17.0", react: "^18.2.0", "react-dom": "18.3.1" } as Record<string, string>,
  devDependencies: { "@types/react": "~18.3.0" } as Record<string, string>,
};
const CURRENT: Record<string, string> = {
  lodash: "4.17.21",
  react: "18.3.1",
  "react-dom": "18.3.1",
  "@types/react": "18.3.3",
};

let dir: string;
let breaking: (versions: Record<string, string>) => boolean;
const file = () => path.join(dir, "package.json");
const manifest = () => JSON.parse(readFileSync(file(), "utf8")) as typeof ORIGINAL;
const installs = () =>
  vi.mocked(runCommand).mock.calls.flatMap(([, args]) => (args[0] === "install" && args[1] ? [args.slice(1)] : []));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-coupled-"));
  writeFileSync(file(), JSON.stringify(ORIGINAL, null, "\t")); // tabs, no final newline
  breaking = () => false;
  clearConfigCache();
  stubRegistry(REGISTRY);
  const versions = (): Record<string, string> => {
    const { dependencies, devDependencies } = manifest();
    const floor = ([name, range]: [string, string]) => {
      const original = ORIGINAL.dependencies[name] ?? ORIGINAL.devDependencies[name];
      return [name, range === original ? CURRENT[name] : semver.minVersion(range)!.version];
    };
    return Object.fromEntries(Object.entries({ ...dependencies, ...devDependencies }).map(floor));
  };
  vi.mocked(runCommand).mockReset();
  vi.mocked(runCommand).mockImplementation(async (_cmd, args) => {
    const ok = { stdout: "", stderr: "", exitCode: 0 };
    if (args[0] === "outdated") {
      const list = Object.keys(CURRENT).map((name) => {
        const { latest } = REGISTRY[name];
        return [name, { current: CURRENT[name], wanted: CURRENT[name], latest }];
      });
      return { ...ok, stdout: JSON.stringify(Object.fromEntries(list)), exitCode: 1 };
    }
    if (args[0] === "install" && args[1]) {
      const pkg = manifest();
      for (const spec of args.slice(1).filter((a) => !a.startsWith("--"))) {
        const [name, version] = [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)];
        const section = name in pkg.devDependencies ? pkg.devDependencies : pkg.dependencies;
        section[name] = args.includes("--save-exact") || !/^\d/.test(version) ? version : `^${version}`;
      }
      writeFileSync(file(), JSON.stringify(pkg, null, 2));
      const now = versions();
      for (const [name, version] of Object.entries(now)) {
        const peers = REGISTRY[name].versions?.[version]?.peerDependencies ?? {};
        for (const [peer, range] of Object.entries(peers)) {
          if (!semver.satisfies(now[peer], range)) {
            const stderr = `npm error code ERESOLVE\nnpm error Found: ${peer}@${now[peer]}\nnpm error peer ${peer}@"${range}" from ${name}@${version}`;
            throw Object.assign(new Error("Command failed: npm install"), { stderr });
          }
        }
      }
    }
    if (args[0] === "test" && breaking(versions())) throw Object.assign(new Error("x"), { stderr: "1 test failed\n" });
    return ok;
  });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const run = (): Promise<BatchReport> => runBatchUpgrade({ cwd: dir, mode: "all", yes: true, isolate: true });
const REACT = ["react", "react-dom", "@types/react"];

describe("runBatchUpgrade --isolate: packages that must move together", () => {
  it("lands react, react-dom and @types/react in one install with one test run", async () => {
    const report = await run();
    expect(report.failed).toEqual([]);
    expect(report.upgraded.map((u) => [u.name, u.to, u.group])).toEqual([
      ["lodash", "4.18.1", undefined],
      ["react", "19.3.1", REACT],
      ["react-dom", "19.3.1", REACT],
      ["@types/react", "19.2.0", REACT],
    ]);
    expect(report.tests).toBe("passed");
    expect(installs()).toHaveLength(2);
    expect(vi.mocked(runCommand).mock.calls.filter(([, args]) => args[0] === "test")).toHaveLength(2);
  });

  it("keeps how each package is declared: caret, exact pin, tilde, and its section", async () => {
    await run();
    expect(manifest()).toMatchObject({
      dependencies: { lodash: "^4.18.1", react: "^19.3.1", "react-dom": "19.3.1" },
      devDependencies: { "@types/react": "~19.2.0" },
    });
  });

  it("installs packages declared differently in one command, and keeps an alias on its own package", async () => {
    const pkg = {
      dependencies: { a: "^1.0.0", b: "1.0.0", c: "npm:real@^1.0.0" },
      devDependencies: { d: "~1.0.0", e: "npm:@s/real@1.0.0" },
      optionalDependencies: { f: "^1.0.0" },
    };
    const names = ["b", "a", "c", "d", "e", "f"];
    writeFileSync(file(), JSON.stringify(pkg, null, 4) + "\n");
    vi.mocked(runCommand).mockReset();
    vi.mocked(runCommand).mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    await installPackagesTogether(
      dir,
      names.map((name) => ({ name, version: "2.0.0" })),
      "npm"
    );
    expect(vi.mocked(runCommand).mock.calls.map(([cmd, args]) => [cmd, ...args].join(" "))).toEqual([
      "npm install b@2.0.0 e@npm:@s/real@2.0.0 --save-exact",
    ]);
    expect(readFileSync(file(), "utf8")).toBe(
      JSON.stringify(
        {
          dependencies: { a: "^2.0.0", b: "1.0.0", c: "npm:real@^2.0.0" },
          devDependencies: { d: "~2.0.0", e: "npm:@s/real@1.0.0" },
          optionalDependencies: { f: "^2.0.0" },
        },
        null,
        4
      ) + "\n"
    );
  });

  it("reverts the whole unit byte for byte when its tests fail, and keeps the rest", async () => {
    breaking = (v) => v.react === "19.3.1";
    const report = await run();
    expect(report.upgraded.map((u) => u.name)).toEqual(["lodash"]);
    expect(report.failed.map((f) => [f.name, f.stage, f.reason, f.group])).toEqual(
      REACT.map((name) => [name, "test", "1 test failed", REACT])
    );
    const { dependencies, devDependencies } = manifest();
    expect({ ...dependencies, ...devDependencies }).toEqual({
      ...ORIGINAL.dependencies,
      ...ORIGINAL.devDependencies,
      lodash: "^4.18.1",
    });

    writeFileSync(file(), JSON.stringify(ORIGINAL, null, "\t"));
    const before = readFileSync(file());
    breaking = () => true;
    await run();
    expect(readFileSync(file()).equals(before)).toBe(true);
  });

  it("shows the units in the plan without installing anything (--dry-run)", async () => {
    const report = await runBatchUpgrade({ cwd: dir, mode: "all", dryRun: true, isolate: true });
    expect(report.planned.filter((p) => p.group).map((p) => p.name)).toEqual(REACT);
    expect(installs()).toEqual([]);
  });

  it("reads the peer ranges through npm when the registry cannot be asked directly", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    const npm = vi.mocked(runCommand).getMockImplementation()!;
    vi.mocked(runCommand).mockImplementation(async (cmd, args, ...rest) => {
      if (args[0] !== "view") return npm(cmd, args, ...rest);
      // `npm view x@"a || b" version peerDependencies --json`: bare versions for a package without peers.
      const at = args[1].lastIndexOf("@");
      const listed = args[1].slice(at + 1).split(" || ");
      const manifests = listed.map((version) => {
        const peers = REGISTRY[args[1].slice(0, at)].versions?.[version]?.peerDependencies;
        return peers ? { version, peerDependencies: peers } : version;
      });
      return { stdout: JSON.stringify(manifests), stderr: "", exitCode: 0 };
    });
    vi.mocked(fetch).mockClear();
    const report = await run();
    expect(report.failed).toEqual([]);
    expect(report.upgraded.find((u) => u.name === "react-dom")?.group).toEqual(REACT);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("still tries every package alone when peer ranges cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const report = await run();
    expect(report.upgraded.map((u) => u.name)).toContain("lodash");
  });
});
