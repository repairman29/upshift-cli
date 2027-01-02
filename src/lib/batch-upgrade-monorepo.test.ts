/**
 * `upgrade --isolate` in npm, pnpm and Yarn 1 workspaces. The fakes answer like npm 10, pnpm 9 and Yarn 1.22
 * did in a real workspace: what `outdated` lists, which flags `add` needs, and what ends up in the lockfile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runBatchUpgrade } from "./batch-upgrade.js";
import { clearConfigCache } from "./config.js";
import { runCommand } from "./exec.js";
import { installPackagesTogether } from "./package-manager.js";
import { stubRegistry } from "./registry-fixtures.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const run = vi.mocked(runCommand);
const ok = { stdout: "", stderr: "", exitCode: 0 };
const ROOT = { name: "mono", private: true, scripts: { test: "t" }, devDependencies: { ms: "2.0.0" } };
const A = { name: "@acme/a", version: "1.0.0", scripts: { test: "t" }, dependencies: { card: "2.4.0", pay: "2.2.0" } };
let root: string;
let pkgA: string;

const write = (file: string, value: unknown) =>
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
const calls = (sub: string) => run.mock.calls.filter(([, args]) => args[0] === sub && args.length > 1);
const outdated = (stdout: unknown) =>
  run.mockImplementation(async (_cmd, args) =>
    args[0] === "outdated" ? { ...ok, exitCode: 1, stdout: JSON.stringify(stdout) } : ok
  );
const upgrade = (cwd: string, mode: "all" | "minor" = "minor") =>
  runBatchUpgrade({ cwd, mode, yes: true, isolate: true });

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-mono-"));
  pkgA = path.join(root, "packages", "a");
  mkdirSync(pkgA, { recursive: true });
  write(path.join(pkgA, "package.json"), A);
  clearConfigCache();
  stubRegistry({});
  run.mockReset();
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("at the workspace root", () => {
  it("npm: upgrades only the root's own dependencies, from the root's own version", async () => {
    write(path.join(root, "package.json"), { ...ROOT, workspaces: ["packages/*"] });
    write(path.join(root, "package-lock.json"), { lockfileVersion: 3, packages: {} });
    mkdirSync(path.join(root, "node_modules", "ms"), { recursive: true });
    const row = (current: string, dependent: string) => ({ current, wanted: current, latest: "2.1.3", dependent });
    outdated({ ms: [row("1.0.0", "a"), row("2.0.0", path.basename(root))], semver: row("2.0.0", "a") });

    const report = await upgrade(root);
    expect(report.upgraded).toEqual([{ name: "ms", from: "2.0.0", to: "2.1.3", type: "minor" }]);
    expect(calls("install").map(([, args]) => args[1])).toEqual(["ms@2.1.3"]);
  });

  it("npm: still upgrades the root's devDependencies that are not installed yet", async () => {
    write(path.join(root, "package.json"), { ...ROOT, workspaces: ["packages/*"] });
    write(path.join(root, "package-lock.json"), { lockfileVersion: 3, packages: {} });
    mkdirSync(path.join(root, "node_modules"));
    // That lookup runs in a temporary directory, which npm then names as the dependent.
    run.mockImplementation(async (_cmd, args, cwd) => {
      if (args[0] !== "outdated") return ok;
      if (path.resolve(cwd) === path.resolve(root)) return { ...ok, stdout: "{}" };
      const ms = { wanted: "2.0.0", latest: "2.1.3", dependent: path.basename(cwd) };
      return { ...ok, exitCode: 1, stdout: JSON.stringify({ ms }) };
    });

    expect((await upgrade(root)).upgraded.map((u) => u.name)).toEqual(["ms"]);
  });

  it("Yarn 1: keeps only the root's rows and passes the flag that `yarn add` asks for", async () => {
    write(path.join(root, "package.json"), { ...ROOT, workspaces: ["packages/*"] });
    write(path.join(root, "yarn.lock"), "# yarn lockfile v1\n");
    const head = ["Package", "Current", "Wanted", "Latest", "Workspace", "Package Type", "URL"];
    const body = [
      ["ms", "1.0.0", "1.0.0", "2.1.3", "@acme/a", "dependencies", ""],
      ["ms", "2.0.0", "2.0.0", "2.1.3", "mono", "devDependencies", ""],
      ["semver", "7.0.0", "7.0.0", "7.8.6", "@acme/a", "dependencies", ""],
    ];
    outdated({ type: "table", data: { head, body } });

    const report = await upgrade(root);
    expect(report.upgraded.map((u) => [u.name, u.from])).toEqual([["ms", "2.0.0"]]);
    expect(calls("add")).toEqual([
      ["yarn", ["add", "ms@2.1.3", "--dev", "--exact", "--ignore-workspace-root-check"], root],
    ]);
  });

  it("pnpm: passes --workspace-root at the root and never in a workspace package", async () => {
    write(path.join(root, "package.json"), ROOT);
    write(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    write(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    outdated({ ms: { current: "2.0.0", wanted: "2.0.0", latest: "2.1.3" } });
    await upgrade(root);
    expect(calls("add")).toEqual([
      ["pnpm", ["add", "ms@2.1.3", "--save-dev", "--save-exact", "--workspace-root"], root],
    ]);

    run.mockClear();
    const both = [
      { name: "card", version: "8.0.0" },
      { name: "pay", version: "10.5.1" },
    ];
    await installPackagesTogether(pkgA, both, "pnpm");
    await installPackagesTogether(root, [{ name: "ms", version: "2.1.3" }], "pnpm");
    expect(run.mock.calls.map(([, args]) => args.includes("--workspace-root"))).toEqual([false, true]);
  });
});

describe("in a workspace package, an install that exits 0 but breaks a peer range", () => {
  const pnpmLock = (pay: string) =>
    `lockfileVersion: '9.0'\npackages:\n  card@2.4.0:\n    peerDependencies:\n      pay: ^2.0.0\n` +
    `snapshots:\n  card@2.4.0(pay@${pay}):\n    dependencies:\n      pay: ${pay}\n`;
  /** npm leaves pay@2.2.0 at the root for card and gives the workspace its own copy. */
  const npmLock = (pay: string) => ({
    lockfileVersion: 3,
    packages: {
      "": { name: "mono", workspaces: ["packages/*"] },
      "node_modules/@acme/a": { resolved: "packages/a", link: true },
      "node_modules/card": { version: "2.4.0", peerDependencies: { pay: "^2.0.0" } },
      "node_modules/pay": { version: "2.2.0" },
      "packages/a": { name: "@acme/a", version: "1.0.0", dependencies: { card: "2.4.0", pay } },
      ...(pay === "2.2.0" ? {} : { "packages/a/node_modules/pay": { version: pay } }),
    },
  });

  it.each([
    { pm: "pnpm", lockfile: "pnpm-lock.yaml", lock: pnpmLock },
    { pm: "npm", lockfile: "package-lock.json", lock: npmLock },
  ])("$pm: is reverted byte for byte, root lockfile included, and never tested", async ({ pm, lockfile, lock }) => {
    write(path.join(root, "package.json"), pm === "npm" ? { ...ROOT, workspaces: ["packages/*"] } : ROOT);
    if (pm === "pnpm") write(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    mkdirSync(path.join(root, "node_modules", "@acme", "a"), { recursive: true });
    write(path.join(root, lockfile), lock("2.2.0"));
    const files = [path.join(pkgA, "package.json"), path.join(root, "package.json"), path.join(root, lockfile)];
    const before = files.map((f) => readFileSync(f, "utf8"));
    run.mockImplementation(async (_cmd, args) => {
      if (args[0] === "outdated") {
        const pay = { current: "2.2.0", wanted: "2.2.0", latest: "10.5.1", dependent: "a" };
        return { ...ok, exitCode: 1, stdout: JSON.stringify({ pay }) };
      }
      if (["add", "install"].includes(args[0]) && args[1]) {
        write(path.join(pkgA, "package.json"), { ...A, dependencies: { card: "2.4.0", pay: "10.5.1" } });
        write(path.join(root, lockfile), lock("10.5.1"));
      }
      return ok;
    });

    const report = await upgrade(pkgA, "all");
    expect(report.upgraded).toEqual([]);
    expect(report.failed).toMatchObject([
      { name: "pay", stage: "peer", reason: "card@2.4.0 requires peer pay@^2.0.0 (found pay@10.5.1)." },
    ]);
    expect(files.map((f) => readFileSync(f, "utf8"))).toEqual(before);
    expect(run.mock.calls.some(([, args]) => args[0] === "test")).toBe(false);
  });
});
