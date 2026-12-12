import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { gitLogRange } from "./release.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] })
    .toString()
    .trim();
}

describe("gitLogRange", () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "upshift-release-test-"));
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "config", "tag.gpgsign", "false");
    fs.writeFileSync(path.join(repo, "a.txt"), "1");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: first");
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("returns hash|||subject lines for the range", () => {
    git(repo, "tag", "v1.0.0");
    fs.writeFileSync(path.join(repo, "a.txt"), "2");
    git(repo, "commit", "-q", "-am", "fix: second | with pipe");

    const lines = gitLogRange(repo, "v1.0.0", "HEAD").split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^[0-9a-f]{40}\|\|\|fix: second \| with pipe$/);
  });

  it("does not execute shell metacharacters in a (valid) tag name", () => {
    // `;`, `$`, `{`, `}` and `#` are all legal in git ref names.
    const evilTag = "v1;touch${IFS}PWNED;#";
    git(repo, "tag", evilTag);
    fs.writeFileSync(path.join(repo, "a.txt"), "2");
    git(repo, "commit", "-q", "-am", "fix: second");

    const out = gitLogRange(repo, evilTag, "HEAD");
    expect(out).toContain("fix: second");
    expect(fs.existsSync(path.join(repo, "PWNED"))).toBe(false);
  });

  it("does not execute shell metacharacters passed via --from/--to", () => {
    expect(() => gitLogRange(repo, "HEAD;touch${IFS}PWNED2;#", "HEAD")).toThrow();
    expect(fs.existsSync(path.join(repo, "PWNED2"))).toBe(false);
  });

  it("rejects refs that git would parse as options", () => {
    expect(() => gitLogRange(repo, "--output=/tmp/x", "HEAD")).toThrow(/Invalid git ref/);
    expect(() => gitLogRange(repo, "HEAD", "-p")).toThrow(/Invalid git ref/);
  });
});
