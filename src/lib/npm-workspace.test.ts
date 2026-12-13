import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { npmWorkspaceContext, specLinksToWorkspace } from "./npm-workspace.js";
import { npmRegistry } from "./yarn-berry.js";

let dir: string;
const write = (rel: string, content: unknown) => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};
const sub = (rel: string) => path.join(dir, rel);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-npm-ws-unit-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("specLinksToWorkspace", () => {
  it("links local protocols and ranges the workspace version satisfies", () => {
    for (const spec of ["workspace:*", "workspace:^", "file:../ui", "link:../ui", "*", "", "latest", "^1.0.0", "1.x"]) {
      expect(specLinksToWorkspace(spec, "1.2.0"), spec).toBe(true);
    }
    expect(specLinksToWorkspace("^2.0.0-beta.0", "2.0.0-beta.3")).toBe(true);
  });

  it("does not link a range the workspace version misses (npm installs from the registry)", () => {
    expect(specLinksToWorkspace("^0.2.4", "1.0.0")).toBe(false);
    expect(specLinksToWorkspace("^1.0.0", undefined)).toBe(false);
    expect(specLinksToWorkspace("github:acme/ui", "1.0.0")).toBe(false);
  });
});

describe("npmWorkspaceContext", () => {
  beforeEach(() => {
    write("package.json", {
      name: "root",
      private: true,
      workspaces: ["packages/*"],
      dependencies: { "@acme/ui": "*" },
    });
    write("packages/web/package.json", {
      name: "@acme/web",
      version: "1.0.0",
      dependencies: { "@acme/ui": "^1.0.0", ms: "2.0.0", other: "^3" },
    });
    write("packages/ui/package.json", { name: "@acme/ui", version: "1.4.0" });
    write("packages/other/package.json", { name: "other", version: "1.0.0" });
  });

  it("is null for a standalone project", () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    write("package.json", { name: "solo", dependencies: { ms: "2.0.0" } });
    expect(npmWorkspaceContext(dir)).toBeNull();
  });

  it("finds linked siblings, but not same-named deps outside the workspace's version", () => {
    const ctx = npmWorkspaceContext(sub("packages/web"))!;
    expect(ctx.root).toBe(dir);
    expect(ctx.isRoot).toBe(false);
    expect(ctx.name).toBe("@acme/web");
    expect([...ctx.linkedSiblings]).toEqual(["@acme/ui"]);
    expect([...npmWorkspaceContext(dir)!.linkedSiblings]).toEqual(["@acme/ui"]);
  });

  it("is not installed until node_modules (root) / the scoped link (package) exists", () => {
    expect(npmWorkspaceContext(dir)!.installed).toBe(false);
    expect(npmWorkspaceContext(sub("packages/web"))!.installed).toBe(false);
    mkdirSync(sub("node_modules/@acme"), { recursive: true });
    expect(npmWorkspaceContext(dir)!.installed).toBe(true);
    expect(npmWorkspaceContext(sub("packages/web"))!.installed).toBe(false);
    symlinkSync(sub("packages/web"), sub("node_modules/@acme/web"), "dir");
    expect(npmWorkspaceContext(sub("packages/web"))!.installed).toBe(true);
  });

  it("counts a dangling link as installed (npm reports on it itself)", () => {
    mkdirSync(sub("node_modules/@acme"), { recursive: true });
    symlinkSync(sub("gone"), sub("node_modules/@acme/web"), "dir");
    expect(npmWorkspaceContext(sub("packages/web"))!.installed).toBe(true);
  });

  it("reports sibling package.json files npm cannot read", () => {
    write("packages/bad/package.json", "{ nope");
    const ctx = npmWorkspaceContext(sub("packages/web"))!;
    expect(ctx.invalidWorkspaces.map((w) => w.path)).toEqual([sub("packages/bad")]);
  });

  it("is null (falls back to plain npm) when the root package.json is malformed", () => {
    write("package.json", "{ nope");
    expect(npmWorkspaceContext(sub("packages/web"))).toBeNull();
  });
});

describe("npmRegistry", () => {
  it("prefers npm_config_registry, then .npmrc (package, workspace root, home), else npmjs", () => {
    write("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
    write("packages/web/package.json", { name: "web", version: "1.0.0" });
    const home = sub("home");
    mkdirSync(home);
    const web = sub("packages/web");
    expect(npmRegistry(web, { HOME: home })).toBe("https://registry.npmjs.org");
    write("home/.npmrc", "registry=https://home.example.test/\n");
    expect(npmRegistry(web, { HOME: home })).toBe("https://home.example.test");
    write(
      ".npmrc",
      '; comment\n@acme:registry=https://scoped.example.test\nregistry = "https://root.example.test/npm/"\n'
    );
    expect(npmRegistry(web, { HOME: home })).toBe("https://root.example.test/npm");
    write("packages/web/.npmrc", "registry=https://pkg.example.test\n");
    expect(npmRegistry(web, { HOME: home })).toBe("https://pkg.example.test");
    expect(npmRegistry(web, { HOME: home, npm_config_registry: "https://env.example.test/" })).toBe(
      "https://env.example.test"
    );
    expect(npmRegistry(web, { HOME: home, npm_config_registry: "not a url" })).toBe("https://pkg.example.test");
  });
});
