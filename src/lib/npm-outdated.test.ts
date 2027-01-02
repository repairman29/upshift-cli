/**
 * What `npm outdated` leaves out or mislabels, checked against the rules in npm 10's own source:
 * a devDependency that is not on disk is skipped, and an alias is keyed `<name>:<real>@<range>`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import { getAddArgs } from "./package-manager.js";
import { getOutdatedDependencies } from "./scan.js";

const run = vi.mocked(runCommand);
const LATEST: Record<string, [wanted: string, latest: string]> = {
  express: ["4.18.2", "5.1.0"],
  eslint: ["8.57.1", "10.17.0"],
  typescript: ["5.4.5", "7.1.2"],
  "@corp/lint": ["1.0.0", "2.0.0"],
  "string-width": ["4.2.3", "8.3.0"],
  rxjs: ["8.0.0-alpha.14", "7.8.2"],
};

let dir: string;
let calls: Array<{ cwd: string; npmrc: string | null }>;
let failOutside: boolean;

const write = (rel: string, content: unknown) => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};
const installed = (name: string, version: string) => write(`node_modules/${name}/package.json`, { name, version });
const names = async () => (await getOutdatedDependencies("npm", dir)).map((e) => `${e.name} ${e.current} ${e.latest}`);

/** npm 10's `outdated --json`, from the package.json and node_modules in `cwd`. */
function fakeNpm(cwd: string) {
  const npmrc = path.join(cwd, ".npmrc");
  calls.push({ cwd, npmrc: existsSync(npmrc) ? readFileSync(npmrc, "utf8") : null });
  if (failOutside && cwd !== dir) return { stdout: "", stderr: "npm error code E401\n", exitCode: 1 };
  const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
  const out: Record<string, unknown> = {};
  for (const field of ["dependencies", "devDependencies"]) {
    for (const [name, spec] of Object.entries<string>(pkg[field] ?? {})) {
      if (spec.startsWith("file:")) continue;
      const manifest = path.join(cwd, "node_modules", name, "package.json");
      const current = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : undefined;
      if (!current && field !== "dependencies") continue;
      const alias = /^npm:(.+)@[^@]+$/.exec(spec);
      const [wanted, latest] = LATEST[alias ? alias[1] : name];
      if (current === wanted && wanted === latest) continue;
      out[alias ? spec.replace("npm", name) : name] = { current, wanted, latest };
    }
  }
  return { stdout: JSON.stringify(out), stderr: "", exitCode: Object.keys(out).length ? 1 : 0 };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-npm-outdated-"));
  calls = [];
  failOutside = false;
  run.mockReset();
  run.mockImplementation(async (cmd, args, cwd) => {
    if (cmd !== "npm" || args[0] !== "outdated") throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
    return fakeNpm(String(cwd));
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("devDependencies that are not installed", () => {
  beforeEach(() => {
    write("package.json", {
      dependencies: { express: "^4.18.0" },
      devDependencies: { eslint: "^8.0.0", typescript: "~5.4.0", local: "file:./local" },
    });
    write("package-lock.json", {
      lockfileVersion: 3,
      packages: {
        "node_modules/express": { version: "4.18.2" },
        "node_modules/eslint": { version: "8.50.0", dev: true },
        "node_modules/typescript": { version: "7.1.2", dev: true },
      },
    });
  });

  it("are reported in a fresh clone, except those locked at latest", async () => {
    expect(await getOutdatedDependencies("npm", dir)).toEqual([
      { name: "express", current: "4.18.2", wanted: "4.18.2", latest: "5.1.0", currentSource: "lockfile" },
      {
        name: "eslint",
        current: "8.50.0",
        wanted: "8.57.1",
        latest: "10.17.0",
        type: "devDependencies",
        currentSource: "lockfile",
      },
    ]);
  });

  it("are reported after `npm ci --omit=dev`", async () => {
    installed("express", "4.18.2");
    expect(await names()).toEqual(["express 4.18.2 5.1.0", "eslint 8.50.0 10.17.0"]);
  });

  it("cost no second npm run once installed", async () => {
    for (const [name, version] of Object.entries({ express: "4.18.2", eslint: "8.50.0", typescript: "7.1.2" }))
      installed(name, version);
    installed("local", "1.0.0");
    expect(await names()).toContain("eslint 8.50.0 10.17.0");
    expect(calls).toHaveLength(1);
  });

  it("are looked up with the project's .npmrc, and nothing is left behind", async () => {
    write(".npmrc", "@corp:registry=https://npm.corp.example/\n");
    write("package.json", { devDependencies: { "@corp/lint": "^1.0.0" } });
    expect(await names()).toEqual(["@corp/lint 1.0.0 2.0.0"]);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.npmrc?.includes("npm.corp.example"))).toBe(true);
    const scratch = calls.map((c) => c.cwd).find((cwd) => cwd !== dir)!;
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(path.join(dir, ".npmrc"))).toBe(true);
  });

  it("fail the check when npm cannot look them up, and nothing is left behind", async () => {
    failOutside = true;
    await expect(getOutdatedDependencies("npm", dir)).rejects.toMatchObject({
      code: "OUTDATED_FAILED",
      message: expect.stringContaining(`failed in ${dir}: code E401`),
    });
    expect(calls.filter((c) => c.cwd !== dir && existsSync(c.cwd))).toEqual([]);
  });
});

describe("npm aliases", () => {
  const spec = "npm:string-width@^4.2.3";

  it.each(["dependencies", "devDependencies"])("in %s are reported by their own name", async (field) => {
    write("package.json", { [field]: { "string-width-cjs": spec } });
    expect(await names()).toEqual(["string-width-cjs 4.2.3 8.3.0"]);
    installed("string-width-cjs", "4.2.3");
    expect(await names()).toEqual(["string-width-cjs 4.2.3 8.3.0"]);
  });

  it("are upgraded as the package they point at, not as the registry package with the alias's name", () => {
    const args = (range: string) => getAddArgs("npm", "string-width-cjs", "8.3.0", { range, dev: false });
    expect(args(spec)).toEqual(["install", "string-width-cjs@npm:string-width@8.3.0"]);
    expect(args("npm:string-width@~4.2.3")).toEqual(["install", "string-width-cjs@npm:string-width@~8.3.0"]);
    expect(args("npm:string-width@4.2.3")).toEqual([
      "install",
      "string-width-cjs@npm:string-width@8.3.0",
      "--save-exact",
    ]);
    expect(args("npm:@scope/width@^4.0.0")).toEqual(["install", "string-width-cjs@npm:@scope/width@8.3.0"]);
    expect(args("npm:string-width")).toEqual(["install", "string-width-cjs@npm:string-width@8.3.0"]);
    // Yarn 2+ writes plain ranges and tags this way too: not aliases.
    for (const range of ["npm:^2.0.0", "npm:latest"])
      expect(getAddArgs("yarn", "ms", "2.1.3", { range, dev: false })).toEqual(["add", "ms@2.1.3"]);
  });
});

it("an installed prerelease newer than `latest` is not behind", async () => {
  write("package.json", { dependencies: { rxjs: "8.0.0-alpha.14", express: "^4.18.0" } });
  installed("rxjs", "8.0.0-alpha.14");
  installed("express", "4.18.2");
  expect(await names()).toEqual(["express 4.18.2 5.1.0"]);
});
