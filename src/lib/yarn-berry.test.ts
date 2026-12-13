/**
 * Yarn Berry (yarn.lock v2+) and pnpm workspace monorepos on a cold clone (no node_modules):
 * lockfile parsing, Berry detection and the registry-based outdated check that replaces the
 * `yarn outdated` command Berry doesn't have.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { berryRegistry, getYarnBerryOutdated, isYarnBerry, registrySpec } from "./yarn-berry.js";
import { normalizeOutdated, readLockedVersions, versionsFromYarnLock, yarnDescriptorName } from "./locked-versions.js";
import { BERRY_REGISTRY, BERRY_WS, BERRY_WS_LOCK, PNPM_WS, PNPM_WS_LOCK } from "./monorepo-fixtures.js";

let dir: string;
const write = (rel: string, content: unknown) => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
};
const sub = (rel: string) => path.join(dir, rel);
const ranges = (deps: Record<string, string>) => new Map(Object.entries(deps));

function berryClone() {
  write("package.json", BERRY_WS.root);
  write("packages/web/package.json", BERRY_WS.web);
  write("packages/api/package.json", BERRY_WS.api);
  write("yarn.lock", BERRY_WS_LOCK);
}

function pnpmClone() {
  write("package.json", PNPM_WS.root);
  write("pnpm-workspace.yaml", PNPM_WS.workspaceYaml);
  write("packages/web/package.json", PNPM_WS.web);
  write("packages/api/package.json", PNPM_WS.api);
  write("packages/ui/package.json", PNPM_WS.ui);
  write("pnpm-lock.yaml", PNPM_WS_LOCK);
}

/** Serve BERRY_REGISTRY from a fake registry; returns the list of requested URLs. */
function mockRegistry(registry: Record<string, { latest: string; versions: string[] }> = BERRY_REGISTRY) {
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    urls.push(url);
    const name = decodeURIComponent(url.replace(/^https?:\/\/[^/]+\//, ""));
    const doc = registry[name];
    if (!doc) return new Response("not found", { status: 404, statusText: "Not Found" });
    const versions = Object.fromEntries(doc.versions.map((v) => [v, { name, version: v }]));
    return new Response(JSON.stringify({ name, "dist-tags": { latest: doc.latest }, versions }), { status: 200 });
  });
  return urls;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-berry-"));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("yarnDescriptorName", () => {
  it("takes the name before the first range '@', not the last one", () => {
    expect(yarnDescriptorName("ms@npm:^2.0.0")).toBe("ms");
    expect(yarnDescriptorName("@scope/pkg@npm:^1.0.0")).toBe("@scope/pkg");
    // Aliases and patches contain a second "@": lastIndexOf("@") used to give "lodash-legacy@npm:lodash".
    expect(yarnDescriptorName("lodash-legacy@npm:lodash@^3.10.0")).toBe("lodash-legacy");
    expect(yarnDescriptorName("typescript@patch:typescript@npm%3A~5.4.5#optional!builtin<compat/typescript>")).toBe(
      "typescript"
    );
    expect(yarnDescriptorName("@types/node@npm:@types/node@^20")).toBe("@types/node");
  });
});

describe("versionsFromYarnLock (Yarn Berry, real Yarn 4.19 lockfile)", () => {
  it("resolves per declared range when one package is locked at several versions", () => {
    const web = versionsFromYarnLock(BERRY_WS_LOCK, ranges(BERRY_WS.web.dependencies));
    expect(web.get("ms")).toBe("2.1.3");
    expect(web.get("react")).toBe("18.3.1");
    const api = versionsFromYarnLock(BERRY_WS_LOCK, ranges(BERRY_WS.api.dependencies));
    expect(api.get("ms")).toBe("2.0.0");
    expect(api.get("react")).toBe("19.3.1");
    expect(api.get("@stripe/stripe-js")).toBe("5.10.0");
  });

  it("resolves npm: aliases to the alias name and the aliased package's version", () => {
    const web = versionsFromYarnLock(BERRY_WS_LOCK, ranges(BERRY_WS.web.dependencies));
    expect(web.get("lodash-legacy")).toBe("3.10.1");
    expect(web.has("lodash-legacy@npm:lodash")).toBe(false);
  });

  it("reads the version of patched packages (typescript's builtin compat patch)", () => {
    const root = versionsFromYarnLock(BERRY_WS_LOCK, ranges(BERRY_WS.root.devDependencies));
    expect(root.get("typescript")).toBe("5.4.5");
    expect(root.get("eslint")).toBe("8.57.1");
    expect(root.get("@typescript-eslint/parser")).toBe("7.18.0");
  });

  it("never reports workspace packages (0.0.0-use.local) or __metadata as versions", () => {
    const web = versionsFromYarnLock(BERRY_WS_LOCK, ranges(BERRY_WS.web.dependencies));
    expect(web.has("api")).toBe(false);
    const all = versionsFromYarnLock(
      BERRY_WS_LOCK,
      ranges({ api: "workspace:*", web: "workspace:*", root: "workspace:." })
    );
    expect(all.has("api")).toBe(false);
    expect(all.has("web")).toBe(false);
    expect(all.has("root")).toBe(false);
    expect(all.has("__metadata")).toBe(false);
    expect([...all.values()].some((v) => v.includes("use.local"))).toBe(false);
  });

  it("skips portal:/link:/file: entries", () => {
    const lock = [
      "__metadata:\n  version: 8\n",
      '"local-lib@portal:../lib::locator=app%40workspace%3A.":\n  version: 0.0.0-use.local\n  resolution: "local-lib@portal:../lib::locator=app%40workspace%3A."\n',
      '"vendored@file:./vendor/vendored.tgz::locator=app%40workspace%3A.":\n  version: 1.2.3\n  resolution: "vendored@file:./vendor/vendored.tgz#./vendor/vendored.tgz::hash=1&locator=app%40workspace%3A."\n',
      '"real@npm:^1.0.0":\n  version: 1.4.0\n  resolution: "real@npm:1.4.0"\n',
    ].join("\n");
    const got = versionsFromYarnLock(
      lock,
      ranges({
        "local-lib": "portal:../lib",
        vendored: "file:./vendor/vendored.tgz",
        real: "^1.0.0",
      })
    );
    expect(Object.fromEntries(got)).toEqual({ real: "1.4.0" });
  });
});

describe("readLockedVersions in workspace packages (cold clone)", () => {
  it("Yarn Berry: each workspace reads the root yarn.lock with its own ranges", () => {
    berryClone();
    expect(Object.fromEntries(readLockedVersions(dir))).toMatchObject({
      typescript: "5.4.5",
      eslint: "8.57.1",
      "@typescript-eslint/parser": "7.18.0",
    });
    expect(Object.fromEntries(readLockedVersions(sub("packages/web")))).toEqual({
      "lodash-legacy": "3.10.1",
      ms: "2.1.3",
      react: "18.3.1",
    });
    expect(Object.fromEntries(readLockedVersions(sub("packages/api")))).toEqual({
      "@stripe/stripe-js": "5.10.0",
      ms: "2.0.0",
      react: "19.3.1",
    });
  });

  it("pnpm: reads each importer, including catalog: specifiers, and skips workspace links", () => {
    pnpmClone();
    expect(Object.fromEntries(readLockedVersions(sub("packages/web")))).toEqual({
      "lucide-react": "0.563.0",
      ms: "2.0.0",
      react: "18.3.1",
    });
    expect(Object.fromEntries(readLockedVersions(sub("packages/api")))).toEqual({
      ms: "2.0.0",
      react: "19.3.1",
      "web-push": "3.6.7",
    });
    expect(readLockedVersions(dir).get("@typescript-eslint/parser")).toBe("7.18.0");
  });
});

describe("fillMissingCurrent without a lockfile entry", () => {
  it("uses the in-range `wanted` rather than the floor of an open range (no phantom major debt)", () => {
    write("package.json", { name: "x", dependencies: { ms: ">=1.0.0", left: "^1.0.0" } });
    const [ms, left] = normalizeOutdated(dir, [
      { name: "ms", wanted: "2.1.3", latest: "3.0.0" },
      { name: "left", wanted: "9.0.0", latest: "9.0.0" },
    ]);
    expect(ms).toMatchObject({ current: "2.1.3", currentSource: "package.json" });
    // A `wanted` outside the declared range is not trusted: fall back to the range floor.
    expect(left).toMatchObject({ current: "1.0.0", currentSource: "package.json" });
  });
});

describe("isYarnBerry", () => {
  it("detects Berry from the lockfile's __metadata block, also from a workspace package", () => {
    berryClone();
    expect(isYarnBerry(dir)).toBe(true);
    expect(isYarnBerry(sub("packages/web"))).toBe(true);
  });

  it("is false for a Yarn 1 lockfile even with a .yarnrc.yml around", () => {
    write("package.json", { name: "x" });
    write("yarn.lock", "# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n");
    write(".yarnrc.yml", "nodeLinker: node-modules\n");
    expect(isYarnBerry(dir)).toBe(false);
  });

  it("is false when another package manager's lockfile governs the project", () => {
    pnpmClone();
    expect(isYarnBerry(sub("packages/web"))).toBe(false);
  });

  it("without a lockfile, follows packageManager (yarn@2+) or .yarnrc.yml", () => {
    write("package.json", { name: "x", packageManager: "yarn@4.19.0" });
    expect(isYarnBerry(dir)).toBe(true);
    write("package.json", { name: "x", packageManager: "yarn@1.22.22" });
    expect(isYarnBerry(dir)).toBe(false);
    write("package.json", { name: "x" });
    expect(isYarnBerry(dir)).toBe(false);
    write(".yarnrc.yml", "nodeLinker: pnp\n");
    expect(isYarnBerry(dir)).toBe(true);
  });
});

describe("registrySpec", () => {
  it("returns the registry package and range for plain and npm: specs", () => {
    expect(registrySpec("react", "^18.2.0")).toEqual({ pkg: "react", range: "^18.2.0" });
    expect(registrySpec("ms", "npm:^2.0.0")).toEqual({ pkg: "ms", range: "^2.0.0" });
    expect(registrySpec("lodash-legacy", "npm:lodash@^3.10.0")).toEqual({ pkg: "lodash", range: "^3.10.0" });
    expect(registrySpec("types", "npm:@types/node@^20")).toEqual({ pkg: "@types/node", range: "^20" });
    expect(registrySpec("any", "*")).toEqual({ pkg: "any", range: "*" });
  });

  it("skips specs that are not registry ranges", () => {
    for (const spec of [
      "workspace:*",
      "workspace:^",
      "patch:typescript@npm%3A~5.4.5#./patches/ts.patch",
      "portal:../lib",
      "link:../lib",
      "file:./vendor/x.tgz",
      "catalog:",
      "github:user/repo",
      "git+https://github.com/user/repo.git",
      "https://example.com/pkg.tgz",
      "latest",
    ]) {
      expect(registrySpec("x", spec), spec).toBeNull();
    }
  });
});

describe("berryRegistry", () => {
  it("reads npmRegistryServer from .yarnrc.yml at the workspace root", () => {
    berryClone();
    expect(berryRegistry(sub("packages/web"))).toBe("https://registry.npmjs.org");
    write(".yarnrc.yml", 'nodeLinker: node-modules\nnpmRegistryServer: "https://npm.example.test/"\n');
    expect(berryRegistry(sub("packages/web"))).toBe("https://npm.example.test");
  });
});

describe("getYarnBerryOutdated", () => {
  it("lists every direct dependency the registry has a newer latest for; current is left to yarn.lock", async () => {
    berryClone();
    const urls = mockRegistry();
    const web = await getYarnBerryOutdated(sub("packages/web"));
    expect(web).toEqual([
      { name: "lodash-legacy", current: "", wanted: "3.10.1", latest: "4.18.1", type: "dependencies" },
      { name: "ms", current: "", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
      { name: "react", current: "", wanted: "18.3.1", latest: "19.3.1", type: "dependencies" },
    ]);
    // The alias is looked up under the real package; workspace:* is never sent to the registry.
    expect(urls.sort()).toEqual(["lodash", "ms", "react"].map((n) => `https://registry.npmjs.org/${n}`));
  });

  it("encodes scoped package names for the registry", async () => {
    berryClone();
    const urls = mockRegistry();
    await getYarnBerryOutdated(dir);
    expect(urls).toContain("https://registry.npmjs.org/@typescript-eslint%2Fparser");
  });

  it("feeds normalizeOutdated: current comes from yarn.lock and entries locked at latest drop out", async () => {
    berryClone();
    mockRegistry();
    const web = normalizeOutdated(sub("packages/web"), await getYarnBerryOutdated(sub("packages/web")));
    expect(web.map((e) => [e.name, e.current, e.latest, e.currentSource])).toEqual([
      ["lodash-legacy", "3.10.1", "4.18.1", "lockfile"],
      ["react", "18.3.1", "19.3.1", "lockfile"],
    ]);
    const api = normalizeOutdated(sub("packages/api"), await getYarnBerryOutdated(sub("packages/api")));
    expect(api.map((e) => [e.name, e.current, e.latest])).toEqual([
      ["@stripe/stripe-js", "5.10.0", "10.5.0"],
      ["ms", "2.0.0", "2.1.3"],
    ]);
  });

  it("skips packages the registry can't serve with a note, and fails if none can be fetched", async () => {
    berryClone();
    const { lodash: _lodash, ...partial } = BERRY_REGISTRY;
    void _lodash;
    mockRegistry(partial);
    const stderr = vi.mocked(process.stderr.write);
    const web = await getYarnBerryOutdated(sub("packages/web"));
    expect(web.map((e) => e.name)).toEqual(["ms", "react"]);
    expect(String(stderr.mock.calls.flat().join(""))).toMatch(/skipped 1 package .*lodash-legacy \(404 Not Found\)/);

    mockRegistry({});
    await expect(getYarnBerryOutdated(sub("packages/web"))).rejects.toMatchObject({
      code: "OUTDATED_FAILED",
      message: expect.stringContaining("did not answer for any package"),
    });
  });

  it("returns nothing without registry dependencies, without touching the network", async () => {
    write("package.json", { name: "x", dependencies: { a: "workspace:*", b: "portal:../b" } });
    const urls = mockRegistry();
    expect(await getYarnBerryOutdated(dir)).toEqual([]);
    expect(urls).toEqual([]);
  });
});
