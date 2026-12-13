import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import {
  detectMonorepo,
  expandWorkspacePatterns,
  findLockfileRoot,
  findWorkspaceRoot,
  formatMonorepoSummary,
  getAllDependencies,
  MonorepoConfigError,
  parsePnpmWorkspaceYaml,
  type MonorepoInfo,
} from "./monorepo.js";

let root: string;

function write(rel: string, content: string | object): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function pkg(rel: string, data: Record<string, unknown>): void {
  write(path.join(rel, "package.json"), data);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-monorepo-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("parsePnpmWorkspaceYaml", () => {
  it("parses a block list with quotes, comments and blank lines", () => {
    const yaml = [
      "# workspace config",
      "packages:",
      "  - 'packages/*'   # libs",
      '  - "apps/*"',
      "",
      "  # tooling",
      "  - tools/cli",
      "  - '!packages/legacy'",
      "catalog:",
      "  react: ^18.0.0",
    ].join("\n");
    expect(parsePnpmWorkspaceYaml(yaml)).toEqual(["packages/*", "apps/*", "tools/cli", "!packages/legacy"]);
  });

  it("handles CRLF line endings without leaking \\r into patterns", () => {
    expect(parsePnpmWorkspaceYaml("packages:\r\n  - packages/*\r\n  - apps/*\r\n")).toEqual(["packages/*", "apps/*"]);
  });

  it("parses inline flow sequences, including multi-line ones", () => {
    expect(parsePnpmWorkspaceYaml("packages: ['packages/*', \"apps/*\"]\n")).toEqual(["packages/*", "apps/*"]);
    expect(parsePnpmWorkspaceYaml("packages: [\n  'a/*',\n  'b/*'\n]\n")).toEqual(["a/*", "b/*"]);
  });

  it("keeps a # that is part of a quoted pattern", () => {
    expect(parsePnpmWorkspaceYaml("packages:\n  - 'odd#dir/*'\n")).toEqual(["odd#dir/*"]);
  });

  it("ignores nested `packages:` keys and returns [] when missing", () => {
    expect(parsePnpmWorkspaceYaml("catalogs:\n  packages:\n    - nope\n")).toEqual([]);
    expect(parsePnpmWorkspaceYaml("")).toEqual([]);
  });

  it("throws on a half-quoted pattern instead of returning a glob that matches nothing", () => {
    expect(() => parsePnpmWorkspaceYaml('packages:\n  - "packages/*\n')).toThrow(
      /line 2: unterminated quoted string "packages\/\*/
    );
    expect(() => parsePnpmWorkspaceYaml("packages:\n  - apps/*'\n")).toThrow(/line 2: unterminated/);
    expect(() => parsePnpmWorkspaceYaml("packages: ['a/*', \"b/*]\n")).toThrow(/line 1: unterminated/);
  });

  it("throws on an unterminated flow list or a scalar `packages:` value", () => {
    expect(() => parsePnpmWorkspaceYaml("packages: ['a/*',\n  'b/*'\n")).toThrow(/line 1: unterminated \[ list/);
    expect(() => parsePnpmWorkspaceYaml("packages: packages/*\n")).toThrow(/must be a list of globs/);
    expect(parsePnpmWorkspaceYaml("packages:   # none yet\n")).toEqual([]);
    expect(parsePnpmWorkspaceYaml("packages: []\n")).toEqual([]);
  });

  it("surfaces a malformed pnpm-workspace.yaml as INVALID_MONOREPO_CONFIG", () => {
    write("pnpm-workspace.yaml", 'packages:\n  - "packages/*\n');
    expect(() => detectMonorepo(root)).toThrow(/pnpm-workspace\.yaml: invalid YAML on line 2/);
  });

  it("strips a UTF-8 BOM", () => {
    expect(parsePnpmWorkspaceYaml("﻿packages:\n  - libs/*\n")).toEqual(["libs/*"]);
  });
});

describe("expandWorkspacePatterns", () => {
  it("dedupes overlapping patterns, sorts, ignores node_modules and non-package dirs", () => {
    pkg("packages/b", { name: "b" });
    pkg("packages/a", { name: "a" });
    pkg("packages/a/node_modules/dep", { name: "dep" });
    mkdirSync(path.join(root, "packages/no-pkg"), { recursive: true });
    write("packages/README.md", "hi");
    expect(expandWorkspacePatterns(root, ["packages/*", "packages/a", "./packages/b/"])).toEqual([
      "packages/a",
      "packages/b",
    ]);
  });

  it("applies !negated exclusions", () => {
    pkg("packages/a", { name: "a" });
    pkg("packages/legacy", { name: "legacy" });
    expect(expandWorkspacePatterns(root, ["packages/*", "!packages/legacy"])).toEqual(["packages/a"]);
  });

  it("supports ** and brace patterns", () => {
    pkg("apps/web", { name: "web" });
    pkg("libs/group/x", { name: "x" });
    expect(expandWorkspacePatterns(root, ["{apps,libs}/**"])).toEqual(["apps/web", "libs/group/x"]);
  });

  it("never treats the root itself as a workspace and tolerates junk entries", () => {
    pkg(".", { name: "root" });
    expect(expandWorkspacePatterns(root, [".", "", "!", 42 as unknown as string])).toEqual([]);
  });
});

describe("detectMonorepo", () => {
  it("returns none for a single package", () => {
    pkg(".", { name: "single" });
    expect(detectMonorepo(root)).toEqual({ type: "none", root, workspaces: [] });
  });

  it("returns none for a directory without package.json", () => {
    expect(detectMonorepo(root).type).toBe("none");
  });

  it("treats empty workspaces ([] or {packages: []}) as not a monorepo", () => {
    pkg(".", { name: "r", workspaces: [] });
    expect(detectMonorepo(root).type).toBe("none");
    pkg(".", { name: "r", workspaces: { packages: [] } });
    expect(detectMonorepo(root).type).toBe("none");
  });

  it("detects npm workspaces", () => {
    pkg(".", { name: "r", workspaces: ["packages/*"] });
    pkg("packages/a", { name: "@acme/a", version: "1.0.0" });
    const info = detectMonorepo(root);
    expect(info.type).toBe("npm-workspaces");
    expect(info.workspaces.map((w) => w.name)).toEqual(["@acme/a"]);
    expect(info.workspaces[0].path).toBe(path.join(root, "packages/a"));
  });

  it("detects yarn workspaces via yarn.lock, .yarnrc.yml, or the packageManager field", () => {
    pkg(".", { name: "r", workspaces: { packages: ["packages/*"] } });
    pkg("packages/a", { name: "a" });
    write("yarn.lock", "");
    expect(detectMonorepo(root).type).toBe("yarn-workspaces");

    rmSync(path.join(root, "yarn.lock"));
    write(".yarnrc.yml", "nodeLinker: node-modules\n");
    expect(detectMonorepo(root).type).toBe("yarn-workspaces");

    rmSync(path.join(root, ".yarnrc.yml"));
    pkg(".", { name: "r", workspaces: ["packages/*"], packageManager: "yarn@4.1.0" });
    expect(detectMonorepo(root).type).toBe("yarn-workspaces");
  });

  it("detects pnpm workspaces with exclusions", () => {
    pkg(".", { name: "r" });
    write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - '!packages/skip'\n");
    pkg("packages/a", { name: "a" });
    pkg("packages/skip", { name: "skip" });
    const info = detectMonorepo(root);
    expect(info.type).toBe("pnpm-workspaces");
    expect(info.workspaces.map((w) => w.name)).toEqual(["a"]);
  });

  it("lerna uses lerna.json packages, else falls back to package.json workspaces", () => {
    pkg(".", { name: "r", workspaces: ["modules/*"] });
    pkg("modules/m", { name: "m" });
    pkg("libs/l", { name: "l" });
    write("lerna.json", { packages: ["libs/*"] });
    expect(detectMonorepo(root).workspaces.map((w) => w.name)).toEqual(["l"]);

    write("lerna.json", { version: "independent", useWorkspaces: true });
    const info = detectMonorepo(root);
    expect(info.type).toBe("lerna");
    expect(info.workspaces.map((w) => w.name)).toEqual(["m"]);
  });

  it("turborepo reads package.json workspaces; pnpm-workspace.yaml takes precedence over turbo.json", () => {
    pkg(".", { name: "r", workspaces: ["apps/*"] });
    write("turbo.json", {});
    pkg("apps/web", { name: "web" });
    expect(detectMonorepo(root)).toMatchObject({ type: "turborepo", workspaces: [{ name: "web" }] });

    pkg(".", { name: "r" });
    write("pnpm-workspace.yaml", "packages: ['apps/*']\n");
    expect(detectMonorepo(root)).toMatchObject({ type: "pnpm-workspaces", workspaces: [{ name: "web" }] });
  });

  it("falls back to the directory name when a workspace has no name", () => {
    pkg(".", { name: "r", workspaces: ["packages/*"] });
    pkg("packages/unnamed", { version: "1.0.0" });
    expect(detectMonorepo(root).workspaces[0].name).toBe("packages/unnamed");
  });

  it("reports (rather than silently drops) workspaces with invalid package.json", () => {
    pkg(".", { name: "r", workspaces: ["packages/*"] });
    pkg("packages/good", { name: "good" });
    write("packages/bad/package.json", "{ not json");
    write("packages/arr/package.json", "[]");
    const info = detectMonorepo(root);
    expect(info.workspaces.map((w) => w.name)).toEqual(["good"]);
    expect(info.invalidWorkspaces?.map((w) => path.basename(w.path)).sort()).toEqual(["arr", "bad"]);
    expect(info.invalidWorkspaces?.find((w) => w.path.endsWith("bad"))?.reason).toMatch(/invalid JSON/);
  });

  it("throws an actionable MonorepoConfigError for an invalid root package.json", () => {
    write("package.json", "{ broken");
    expect(() => detectMonorepo(root)).toThrow(MonorepoConfigError);
    expect(() => detectMonorepo(root)).toThrow(/package\.json: invalid JSON .*Fix the file/);
  });

  it("accepts a root package.json with a UTF-8 BOM", () => {
    write("package.json", "﻿" + JSON.stringify({ name: "r", workspaces: ["p/*"] }));
    pkg("p/x", { name: "x" });
    expect(detectMonorepo(root).workspaces.map((w) => w.name)).toEqual(["x"]);
  });
});

describe("findWorkspaceRoot / findLockfileRoot", () => {
  beforeEach(() => {
    pkg(".", { name: "r", workspaces: ["packages/*"] });
    pkg("packages/a", { name: "a" });
    write("package-lock.json", "{}");
  });

  it("finds the root from inside a workspace package", () => {
    const found = findWorkspaceRoot(path.join(root, "packages/a"));
    expect(found?.root).toBe(root);
  });

  it("returns the root itself when started at the root", () => {
    expect(findWorkspaceRoot(root)?.root).toBe(root);
  });

  it("returns null for a nested package that is not a listed workspace", () => {
    pkg("examples/demo", { name: "demo" });
    expect(findWorkspaceRoot(path.join(root, "examples/demo"))).toBeNull();
  });

  it("skips ancestors with unreadable config instead of throwing", () => {
    write("package.json", "{ broken");
    expect(findWorkspaceRoot(path.join(root, "packages/a"))).toBeNull();
  });

  it("locates the workspace-root lockfile for a workspace package", () => {
    expect(findLockfileRoot(path.join(root, "packages/a"))).toEqual({ dir: root, lockfile: "package-lock.json" });
  });

  it("prefers a lockfile next to the package", () => {
    write("packages/a/yarn.lock", "");
    expect(findLockfileRoot(path.join(root, "packages/a"))).toEqual({
      dir: path.join(root, "packages/a"),
      lockfile: "yarn.lock",
    });
  });

  it("reports no lockfile when none exists anywhere", () => {
    rmSync(path.join(root, "package-lock.json"));
    const dir = path.join(root, "packages/a");
    expect(findLockfileRoot(dir)).toEqual({ dir, lockfile: null });
  });
});

describe("getAllDependencies", () => {
  const mono = (workspaces: Array<[string, Record<string, string>, Record<string, string>?]>): MonorepoInfo => ({
    type: "npm-workspaces",
    root: "/r",
    workspaces: workspaces.map(([name, deps, dev]) => ({
      name,
      path: `/r/${name}`,
      packageJson: { name, version: "1.0.0", dependencies: deps, devDependencies: dev },
    })),
  });

  it("lists unique versions in first-seen order (no repeated specs)", () => {
    const deps = getAllDependencies(
      mono([
        ["a", { lodash: "^4.0.0" }],
        ["b", { lodash: "^3.0.0" }],
        ["c", { lodash: "^4.0.0" }],
      ])
    );
    const lodash = deps.get("lodash")!;
    expect(lodash.versions).toEqual(["^4.0.0", "^3.0.0"]);
    expect(lodash.version).toBe("^4.0.0, ^3.0.0");
    expect(lodash.workspaces).toEqual(["a", "b", "c"]);
    expect(lodash.hasConflict).toBe(true);
  });

  it("does not flag identical specs or workspace: protocol links as conflicts", () => {
    const deps = getAllDependencies(
      mono([
        ["a", { react: "^18.0.0", "@acme/ui": "workspace:*" }],
        ["b", { react: "^18.0.0", "@acme/ui": "workspace:^" }],
      ])
    );
    expect(deps.get("react")!.hasConflict).toBe(false);
    expect(deps.get("@acme/ui")!.hasConflict).toBe(false);
  });

  it("counts a workspace once when a dep is in both dependencies and devDependencies", () => {
    const deps = getAllDependencies(mono([["a", { x: "1.0.0" }, { x: "1.0.0" }]]));
    expect(deps.get("x")!.workspaces).toEqual(["a"]);
  });
});

describe("formatMonorepoSummary", () => {
  it("pluralises correctly", () => {
    const base = { root: "/r", workspaces: [] } as Omit<MonorepoInfo, "type">;
    expect(formatMonorepoSummary({ ...base, type: "none" })).toBe("Single package (not a monorepo)");
    expect(
      formatMonorepoSummary({
        ...base,
        type: "pnpm-workspaces",
        workspaces: [{ name: "a", path: "/r/a", packageJson: { name: "a", version: "1" } }],
      })
    ).toBe("pnpm-workspaces with 1 package");
    expect(formatMonorepoSummary({ ...base, type: "npm-workspaces" })).toBe("npm-workspaces with 0 packages");
  });
});
