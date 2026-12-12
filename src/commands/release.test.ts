import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { escapeMarkdownInline, gitLogRange, parseCommitLine, renderReleaseMarkdown } from "./release.js";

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

describe("parseCommitLine", () => {
  const h = "0123456789abcdef0123456789abcdef01234567";

  it("parses type, scope and breaking bang", () => {
    expect(parseCommitLine(`${h}|||feat(api)!: drop v1`)).toEqual({
      hash: "0123456",
      type: "feat",
      scope: "api",
      message: "drop v1",
      breaking: true,
    });
  });

  it("lowercases the type and keeps `|||` inside the subject", () => {
    const c = parseCommitLine(`${h}|||Fix: a ||| b`);
    expect(c.type).toBe("fix");
    expect(c.message).toBe("a ||| b");
  });

  it("files non-conventional subjects under chore", () => {
    expect(parseCommitLine(`${h}|||Merge pull request #1 from x/y`)).toMatchObject({
      type: "chore",
      message: "Merge pull request #1 from x/y",
      breaking: false,
    });
  });
});

describe("escapeMarkdownInline", () => {
  it("entity-escapes angle brackets outside code spans", () => {
    expect(escapeMarkdownInline("add <Select> prop")).toBe("add &lt;Select&gt; prop");
  });
  it("leaves code spans untouched", () => {
    expect(escapeMarkdownInline("use `a<b>` and <c>")).toBe("use `a<b>` and &lt;c&gt;");
  });
  it("leaves ordinary markdown (bold, links) alone", () => {
    expect(escapeMarkdownInline("**x** [y](z)")).toBe("**x** [y](z)");
  });
});

describe("renderReleaseMarkdown", () => {
  const c = (type: string, message: string, breaking = false, scope?: string) => ({
    hash: "abc1234",
    type,
    message,
    breaking,
    scope,
  });

  it("does not emit an empty section when every commit of a type is breaking", () => {
    const md = renderReleaseMarkdown("v2.0.0", "2026-01-01", [c("feat", "new api", true), c("fix", "bug")]);
    expect(md).toContain("### ⚠ Breaking Changes\n\n- new api ([abc1234])");
    expect(md).not.toContain("### Features");
    expect(md).toContain("### Bug Fixes\n\n- bug ([abc1234])");
  });

  it("orders known types first and title-cases unknown ones", () => {
    const md = renderReleaseMarkdown("v1", "2026-01-01", [c("wip", "x"), c("docs", "y"), c("feat", "z")]);
    expect(md.indexOf("### Features")).toBeLessThan(md.indexOf("### Documentation"));
    expect(md.indexOf("### Documentation")).toBeLessThan(md.indexOf("### Wip"));
  });

  it("escapes HTML-looking text in messages and scopes", () => {
    const md = renderReleaseMarkdown("v1", "2026-01-01", [c("feat", "support <Foo>", false, "<ui>")]);
    expect(md).toContain("- **&lt;ui&gt;:** support &lt;Foo&gt; ([abc1234])");
  });

  it("skips a chore section made only of Co-Authored noise", () => {
    const md = renderReleaseMarkdown("v1", "2026-01-01", [c("chore", "Co-Authored-By: x")]);
    expect(md).toBe("## v1 (2026-01-01)\n");
  });
});
