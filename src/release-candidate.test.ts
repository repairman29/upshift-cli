/**
 * Release safety: merging a version bump must not publish it, and the npm tarball must not
 * carry unexpected files or private data. Runs the real scripts; no network.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version: string;
  license: string;
  scripts: Record<string, string>;
};

function node(args: string[], env: Record<string, string> = {}, cwd = ROOT) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITHUB_")));
  const r = spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...base, ...env } });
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

  describe("on a manual run on main", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "upshift-guard-test-"));
      writeFileSync(join(dir, "package.json"), '{"version":"1.2.0"}');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const release = (changelog: string) => {
      writeFileSync(join(dir, "CHANGELOG.md"), changelog);
      const env = { ...actions, GITHUB_EVENT_NAME: "workflow_dispatch" };
      return node([join(ROOT, "scripts/publish-guard.mjs")], env, dir);
    };
    const dated = "## 1.2.0 (2027-01-02)\n\n- New\n\n## 1.1.0 (2026-01-01)\n\n- Old\n";

    it("continues when the version has dated notes", () => {
      expect(release(`# Changelog\n\n${dated}`).code).toBe(0);
      expect(release(`# Changelog\n\n## Unreleased\n\n${dated}`).code).toBe(0);
    });

    it("refuses to ship changes that are still listed as unreleased", () => {
      const r = release(`# Changelog\n\n## Unreleased\n\n### Fixed\n\n- Not in the notes\n\n${dated}`);
      expect(r.code).toBe(1);
      expect(r.out).toContain("Move them into the 1.2.0 section");
    });

    it("refuses a version with no notes or no date", () => {
      expect(release("# Changelog\n\n## 1.1.0 (2026-01-01)\n\n- Old\n").code).toBe(1);
      expect(release("# Changelog\n\n## 1.2.0\n\n- New\n").code).toBe(1);
      expect(release("# Changelog\n\n## 1.2.0 (2027-01-02)\n\n## 1.1.0 (2026-01-01)\n\n- Old\n").code).toBe(1);
    });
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
    ["google-oauth-secret", ["GOC", "SPX-", "a1".repeat(14)]],
    ["gitlab-token", ["glp", "at-", "a1".repeat(10)]],
    ["model-host-token", ["h", "f_", "a1".repeat(17)]],
    ["model-host-token", ["gs", "k_", "a1".repeat(26)]],
    ["model-host-token", ["xa", "i-", "a1".repeat(40)]],
    ["supabase-key", ["sb", "p_", "a1".repeat(20)]],
    ["discord-webhook", ["discord.com/api/web", "hooks/", "1".repeat(18), "/", "a1".repeat(34)]],
    ["npmrc-auth", ["//npm.example.com/:_auth", "Token=", "a1b2".repeat(9)]],
    ["url-password", ["https://deploy", ":", "a1b2c3d4e5", "@example.com/x"]],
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

  it("allows a token read from the environment and a placeholder password", () => {
    put("README.md", "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nhttps://user:<password>@example.com\n");
    expect(audit().code).toBe(0);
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

describe("tarball smoke test", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "upshift-smoke-test-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The passing case needs the npm registry, so it runs before each publish instead.
  it("stops at a tarball that fails the audit, before installing it", () => {
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package/package.json"), '{"name":"upshift-cli","version":"9.9.9"}');
    writeFileSync(join(dir, "package/.env"), "A=1\n");
    expect(spawnSync("tar", ["-czf", "bad.tgz", "package"], { cwd: dir }).status).toBe(0);
    const r = node(["scripts/smoke-tarball.mjs", join(dir, "bad.tgz")]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(".env: unexpected-file");
    expect(r.out).not.toContain("installs in a clean project");
  });

  it("publishing runs it on the fresh build", () => {
    expect(pkg.scripts["smoke:tarball"]).toBe("node scripts/smoke-tarball.mjs");
    expect(pkg.scripts.prepublishOnly).toMatch(/npm run build && npm run smoke:tarball$/);
  });
});

describe("source audit", () => {
  let repo: string;
  // Assembled at runtime so the repo itself holds no secret-shaped literals.
  const fakeKey = ["sk", "-proj-", "b2".repeat(20)].join("");
  const git = (...args: string[]) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    const r = spawnSync("git", ["-C", repo, ...identity, ...args], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  };
  const commit = (file: string, text: string, message = "change") => {
    writeFileSync(join(repo, file), text);
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  const audit = (...args: string[]) => node(["scripts/audit-source.mjs", "--repo", repo, ...args]);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "upshift-source-audit-"));
    git("init", "-q");
    commit("a.txt", "clean\n");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("passes a clean repository and says what it covered", () => {
    const r = audit("--full-history");
    expect(r.out).toContain("OK, 1 tracked files, 1 commits");
    expect(r.code).toBe(0);
  });

  it("finds a key in a tracked file without printing it", () => {
    commit("a.txt", `ok\nkey=${fakeKey}\n`);
    const r = audit("--no-history");
    expect(r.code).toBe(1);
    expect(r.out).toContain("a.txt:2: ai-api-key");
    expect(r.out).not.toContain(fakeKey);
  });

  it("finds a key that was deleted again, also behind a bare carriage return", () => {
    commit("a.txt", `progress\r${fakeKey}\n`);
    commit("a.txt", "clean\n");
    expect(audit("--no-history").code).toBe(0);
    const r = audit();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/[0-9a-f]{7,} a\.txt: ai-api-key/);
    expect(r.out).not.toContain(fakeKey);
  });

  it("finds keys in commit messages and on other branches", () => {
    git("switch", "-q", "-c", "side");
    commit("b.txt", "b\n", `subject\n\nused ${fakeKey}`);
    git("switch", "-q", "-");
    const r = audit();
    expect(r.code).toBe(1);
    expect(r.out).toContain("commit message: ai-api-key");
  });

  it("does not let an allowed made-up value hide a real one on the same line", () => {
    const allowed = ["/ho", "me/user/project"].join("");
    commit("a.txt", `${allowed}\n`);
    expect(audit().code).toBe(0);
    commit("a.txt", `${allowed} ${["/ho", "me/someone/app"].join("")}\n`);
    expect(audit().code).toBe(1);
  });

  it("does not pass a shallow clone off as the full history", () => {
    commit("a.txt", "two\n");
    const shallow = join(repo, "shallow");
    git("clone", "-q", "--depth", "1", pathToFileURL(repo).href, shallow);
    const run = (...args: string[]) => node(["scripts/audit-source.mjs", "--repo", shallow, ...args]);
    expect(run("--full-history").code).toBe(1);
    expect(run().out).toContain("older commits NOT checked");
  });

  it("this repository's tracked files are clean, and publishing checks them", () => {
    const r = node(["scripts/audit-source.mjs", "--no-history"]);
    expect(r.out).toContain("source audit: OK");
    expect(r.code).toBe(0);
    expect(pkg.scripts.prepublishOnly).toContain("npm run audit:source");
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
