/**
 * Release safety: merging a version bump must not publish it, and the npm tarball must not
 * carry unexpected files or private data. Runs the real scripts; no network.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version: string;
  license: string;
  scripts: Record<string, string>;
};

function node(args: string[], env: Record<string, string> = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITHUB_")));
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { ...base, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe("publish guard", () => {
  const guard = (env: Record<string, string>) => node(["scripts/publish-guard.mjs"], env);
  const actions = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" };

  it("refuses the run that merging to main starts", () => {
    const r = guard({ ...actions, GITHUB_EVENT_NAME: "push" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Run workflow");
  });

  it("refuses a local publish and a manual run from another branch", () => {
    expect(guard({}).code).toBe(1);
    expect(guard({ ...actions, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/dev" }).code).toBe(1);
  });

  it("allows a manual run on main", () => {
    expect(guard({ ...actions, GITHUB_EVENT_NAME: "workflow_dispatch" }).code).toBe(0);
  });

  it("is wired so `npm publish` cannot skip it", () => {
    // npm runs prepublishOnly before packing and aborts on failure, unless scripts are ignored.
    expect(pkg.scripts.prepublishOnly).toMatch(/^node scripts\/publish-guard\.mjs && /);
    const workflow = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    expect(workflow).toMatch(/npm publish/);
    expect(workflow).not.toMatch(/ignore-scripts/);
  });
});

describe("tarball audit", () => {
  let dir: string;
  const put = (rel: string, text: string) => {
    const file = join(dir, "package", rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const audit = () => {
    const tgz = join(dir, "fixture.tgz");
    expect(spawnSync("tar", ["-czf", "fixture.tgz", "package"], { cwd: dir }).status).toBe(0);
    return node(["scripts/audit-tarball.mjs", tgz]);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "upshift-audit-test-"));
    put("package.json", "{}");
    put("README.md", "Point it at http://127.0.0.1:1234 or /home/<user>/project\n");
    put("LICENSE", "Apache License\n");
    put("dist/cli.js", 'const v = "10.8.2";\n');
    put("migrations/README.md", "# Templates\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("passes a clean package", () => {
    const r = audit();
    expect(r.out).toContain("5 files");
    expect(r.code).toBe(0);
  });

  // Assembled at runtime so the repo itself holds no secret-shaped or private literals.
  it.each([
    ["npm-token", ["npm", "_", "a1".repeat(18)]],
    ["github-token", ["gh", "p_", "a1".repeat(18)]],
    ["ai-api-key", ["sk", "-proj-", "a1".repeat(20)]],
    ["aws-access-key", ["AK", "IA", "A1".repeat(8)]],
    ["private-key", ["-----BEGIN ", "PRIVATE KEY", "-----"]],
    ["private-ip", ["192", ".168.", "7.7"]],
    ["private-ip", ["100", ".100.", "7.7"]],
    ["tailnet-host", ["box.tail1234", ".ts", ".net"]],
    ["home-path", ["/ho", "me/", "someone/app"]],
  ])("rejects a planted %s without printing it", (rule, parts) => {
    const value = parts.join("");
    put("dist/cli.js", `ok\nconst x = "${value}";\n`);
    const r = audit();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`dist/cli.js:2: ${rule}`);
    expect(r.out).not.toContain(value);
  });

  it("rejects unexpected files, symlinks and missing build output", () => {
    put(".env", "A=1\n");
    put("dist/cli.js.map", "{}");
    if (process.platform !== "win32") {
      symlinkSync("cli.js", join(dir, "package/dist/link.js"));
    }
    rmSync(join(dir, "package/LICENSE"));
    const r = audit();
    expect(r.code).toBe(1);
    expect(r.out).toContain(".env: unexpected-file");
    expect(r.out).toContain("dist/cli.js.map: unexpected-file");
    if (process.platform !== "win32") {
      expect(r.out).toContain("dist/link.js: not-a-regular-file");
    }
    expect(r.out).toContain("LICENSE: missing");
  });

  it("runs on every `npm pack` and `npm publish`", () => {
    expect(pkg.scripts.prepack).toBe("npm run audit:tarball");
    expect(pkg.scripts["audit:tarball"]).toBe("node scripts/audit-tarball.mjs");
  });
});

describe("release metadata", () => {
  it("package.json, the lockfile and a dated CHANGELOG section agree; license is Apache-2.0", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
    expect([lock.version, lock.packages[""].version]).toEqual([pkg.version, pkg.version]);
    const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").split("\n");
    const heading = changelog.find((line) => line.startsWith(`## ${pkg.version} `));
    expect(heading).toMatch(/ \(\d{4}-\d{2}-\d{2}\)$/);
    expect(pkg.license).toBe("Apache-2.0");
    expect(readFileSync(join(ROOT, "LICENSE"), "utf8")).toMatch(/Apache License\s+Version 2\.0/);
  });
});
