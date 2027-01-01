/**
 * Public docs guard: README.md, CONTRIBUTING.md, CHANGELOG.md, DEPTH.md, migrations/README.md
 * and any docs/**\/*.md are checked for
 *  - links to any repairman29 repository other than the public upshift-cli repo
 *    (the upstream development repo is private, so those links 404 for users),
 *  - relative links and #anchors that don't resolve,
 *  - badges that point at the wrong package, repo, or a missing workflow,
 *  - install docs that don't show `npx upshift-cli@latest` and the real Node minimum,
 *  - `upshift ...` examples that use commands or flags the CLI doesn't have.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";
import { globSync } from "glob";
import type { Command } from "commander";
import { createProgram } from "./program.js";
import { MIN_NODE_VERSION } from "./commands/doctor.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_OWNER = "repairman29";
const PUBLIC_REPO = "upshift-cli";
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  name: string;
  bin: Record<string, string>;
  engines: { node: string };
};

const DOC_FILES = globSync("**/*.md", {
  cwd: ROOT,
  ignore: ["node_modules/**", "dist/**", "coverage/**", "**/node_modules/**"],
}).sort();

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

// ---------- helpers (exported behaviour is exercised by the self-tests below) ----------

/** References to a repairman29 repo that is not the public CLI repo (e.g. the private `upshift`). */
function findNonPublicRepoRefs(text: string): string[] {
  const bad: string[] = [];
  // github.com/repairman29/<repo>, raw/codeload hosts, and `uses: repairman29/<repo>@ref`.
  const re = new RegExp(
    String.raw`(?:github\.com|githubusercontent\.com|codeload\.github\.com)/${PUBLIC_OWNER}/([A-Za-z0-9_.-]+)|uses:\s*${PUBLIC_OWNER}/([A-Za-z0-9_.-]+)@`,
    "g"
  );
  for (const m of text.matchAll(re)) {
    const repo = (m[1] ?? m[2]).replace(/\.git$/, "");
    if (repo !== PUBLIC_REPO) bad.push(m[0]);
  }
  // Bare "repairman29/upshift" (not followed by "-cli") anywhere, e.g. in prose or `gh` commands.
  for (const m of text.matchAll(new RegExp(String.raw`${PUBLIC_OWNER}/upshift(?![\w-])`, "g"))) {
    bad.push(m[0]);
  }
  return [...new Set(bad)];
}

/** Markdown link/image targets, excluding anything inside fenced code blocks. */
function markdownLinks(md: string): string[] {
  const prose = md.replace(/```[\s\S]*?```/g, "");
  return [...prose.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
}

/** GitHub-style heading anchors for a markdown document. */
function headingAnchors(md: string): Set<string> {
  const prose = md.replace(/```[\s\S]*?```/g, "");
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const m of prose.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

/** Every `upshift ...` invocation in fenced code blocks and inline code spans, as token lists. */
function upshiftInvocations(md: string): string[][] {
  const snippets: string[] = [];
  for (const block of md.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const line of block[1].split("\n")) snippets.push(line.replace(/\s+#.*$/, ""));
  }
  const prose = md.replace(/```[\s\S]*?```/g, "");
  for (const span of prose.matchAll(/`([^`\n]+)`/g)) snippets.push(span[1]);

  const out: string[][] = [];
  // A shell line can chain commands (`upshift a || test -f x`, `upshift a && upshift b`): check each.
  for (const s of snippets.flatMap((line) => line.split(/\s(?:\|\||&&|;|\|)\s/))) {
    const m = s.match(/(?:^|[\s;&|(])(?:npx\s+(?:-y\s+)?upshift-cli(?:@\S+)?|upshift)(?=\s|$)(.*)$/);
    if (!m) continue;
    out.push(m[1].trim().split(/\s+/).filter(Boolean));
  }
  return out;
}

function flagNames(cmd: Command): Set<string> {
  const names = new Set<string>(["-h", "--help"]);
  for (const o of cmd.options) {
    if (o.short) names.add(o.short);
    if (o.long) names.add(o.long);
  }
  return names;
}

/** Problems with one `upshift` invocation against the real command tree (empty = valid). */
function checkInvocation(program: Command, tokens: string[]): string[] {
  const problems: string[] = [];
  const cmdToken = tokens.find((t) => !t.startsWith("-"));
  let cmd: Command = program;
  if (cmdToken && !cmdToken.startsWith("<") && !cmdToken.startsWith("[") && !cmdToken.includes("…")) {
    const sub = program.commands.find((c) => c.name() === cmdToken || c.aliases().includes(cmdToken));
    if (!sub) return [`unknown command "${cmdToken}"`];
    cmd = sub;
  }
  const allowed = flagNames(cmd);
  if (cmd === program) allowed.add("-V").add("--version");
  for (const t of tokens) {
    if (!/^--?[A-Za-z]/.test(t)) continue;
    const flag = t.split("=")[0];
    if (!allowed.has(flag)) problems.push(`unknown flag ${flag} for "upshift ${cmd === program ? "" : cmd.name()}"`);
  }
  return problems;
}

// ---------- self-tests: the checks above must actually catch regressions ----------

describe("docs guard helpers", () => {
  it("flags links to the private upshift repo but not the public CLI repo", () => {
    const text = [
      "[a](https://github.com/repairman29/upshift/issues)",
      "[b](https://github.com/repairman29/upshift.git)",
      "uses: repairman29/upshift@main",
      "see repairman29/upshift for details",
      "[ok](https://github.com/repairman29/upshift-cli/issues)",
      "[ok](https://github.com/repairman29)",
      "uses: repairman29/upshift-cli@main",
    ].join("\n");
    const bad = findNonPublicRepoRefs(text);
    expect(bad).toEqual(
      expect.arrayContaining([
        "github.com/repairman29/upshift",
        "github.com/repairman29/upshift.git",
        "uses: repairman29/upshift@",
        "repairman29/upshift",
      ])
    );
    expect(bad.some((b) => b.includes("upshift-cli"))).toBe(false);
  });

  it("extracts links outside code fences and computes GitHub anchors", () => {
    const md = "# Hello World\n## Hello World\n[x](a.md#b)\n```\n[y](skip.md)\n```\n![img](i.svg)";
    expect(markdownLinks(md)).toEqual(["a.md#b", "i.svg"]);
    expect([...headingAnchors(md)]).toEqual(["hello-world", "hello-world-1"]);
  });

  it("rejects unknown commands and flags, accepts real ones", () => {
    const program = createProgram();
    expect(checkInvocation(program, ["scan", "--json"])).toEqual([]);
    expect(checkInvocation(program, ["--help"])).toEqual([]);
    expect(checkInvocation(program, ["scan", "--nope"])).toHaveLength(1);
    expect(checkInvocation(program, ["teleport"])).toEqual(['unknown command "teleport"']);
    expect(upshiftInvocations("```bash\nnpx upshift-cli@latest scan --json # hi\n```")).toEqual([["scan", "--json"]]);
    expect(upshiftInvocations("```bash\nupshift upgrade --all --yes || test -f r.json\n```")).toEqual([
      ["upgrade", "--all", "--yes"],
    ]);
    expect(upshiftInvocations("```bash\nupshift scan && upshift plan --json\n```")).toEqual([
      ["scan"],
      ["plan", "--json"],
    ]);
  });
});

// ---------- the real docs ----------

describe("public docs", () => {
  it("finds the docs to check", () => {
    expect(DOC_FILES).toEqual(expect.arrayContaining(["README.md", "CONTRIBUTING.md", "migrations/README.md"]));
  });

  it.each(DOC_FILES)("%s links only to the public repairman29/upshift-cli repo", (file) => {
    expect(findNonPublicRepoRefs(read(file))).toEqual([]);
  });

  it("package metadata and the GitHub Action point at the public repo", () => {
    for (const file of ["package.json", "action.yml"]) {
      expect(findNonPublicRepoRefs(read(file)), file).toEqual([]);
    }
    const meta = JSON.parse(read("package.json"));
    expect(meta.repository.url).toBe(`git+https://github.com/${PUBLIC_OWNER}/${PUBLIC_REPO}.git`);
    expect(meta.bugs.url).toBe(`https://github.com/${PUBLIC_OWNER}/${PUBLIC_REPO}/issues`);
  });

  it("CLI source prints no links to non-public repos", () => {
    const files = globSync("src/**/*.ts", { cwd: ROOT, ignore: ["**/*.test.ts"] });
    const hits = files.flatMap((f) => findNonPublicRepoRefs(read(f)).map((b) => `${f}: ${b}`));
    expect(hits).toEqual([]);
  });

  it.each(DOC_FILES)("%s has no broken relative links or anchors", (file) => {
    const broken: string[] = [];
    for (const link of markdownLinks(read(file))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue; // http(s), mailto, ...
      const [path, anchor] = link.split("#");
      const target = path ? join(dirname(join(ROOT, file)), decodeURIComponent(path)) : join(ROOT, file);
      if (!existsSync(target)) {
        broken.push(`${link} (missing ${relative(ROOT, target)})`);
        continue;
      }
      if (anchor && target.endsWith(".md") && !headingAnchors(readFileSync(target, "utf8")).has(anchor)) {
        broken.push(`${link} (no heading #${anchor})`);
      }
    }
    expect(broken).toEqual([]);
  });

  // The release PR renames "## x.y.z (unreleased)" to a date, which would break these links.
  it.each(DOC_FILES)("%s has no links to an unreleased CHANGELOG heading", (file) => {
    expect(markdownLinks(read(file)).filter((link) => /#.*unreleased/i.test(link))).toEqual([]);
  });

  it("README badges reference this package, this repo, and an existing workflow", () => {
    const readme = read("README.md");
    for (const m of readme.matchAll(/img\.shields\.io\/(?:npm\/v|node\/v|npm\/dm|npm\/l)\/([^/.?)]+(?:-[^/.?)]+)*)/g)) {
      expect(m[1]).toBe(pkg.name);
    }
    for (const m of readme.matchAll(/npmjs\.com\/package\/([^)\s/#?]+)/g)) {
      expect(m[1]).toBe(pkg.name);
    }
    for (const m of readme.matchAll(/github\.com\/([^/]+)\/([^/]+)\/actions\/workflows\/([^/)\s]+)\/badge\.svg/g)) {
      expect(`${m[1]}/${m[2]}`).toBe(`${PUBLIC_OWNER}/${PUBLIC_REPO}`);
      expect(existsSync(join(ROOT, ".github/workflows", m[3])), m[3]).toBe(true);
    }
  });

  it("README install section shows npx upshift-cli@latest and the real Node minimum", () => {
    const readme = read("README.md");
    const install = readme.split(/^## Install\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    expect(install).toContain(`npx ${pkg.name}@latest`);
    expect(install).toContain(`npm install -g ${pkg.name}`);

    // engines.node, doctor's MIN_NODE_VERSION and the documented minimum must agree.
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
    const [major, minor] = MIN_NODE_VERSION.split(".");
    expect(install).toMatch(new RegExp(String.raw`Node\.js ${major}\.${minor}\b`));

    // `npx upshift-cli` only resolves the command if the package has exactly one bin.
    expect(Object.keys(pkg.bin)).toEqual(["upshift"]);
  });

  it.each(DOC_FILES)("%s uses only real upshift commands and flags", (file) => {
    const program = createProgram();
    const problems = upshiftInvocations(read(file)).flatMap((tokens) =>
      checkInvocation(program, tokens).map((p) => `upshift ${tokens.join(" ")}: ${p}`)
    );
    expect(problems).toEqual([]);
  });

  it("README lists every visible CLI command and excludes hidden tombstone commands", () => {
    const readme = read("README.md");
    const commands = createProgram().commands;
    const visible = commands.filter((c) => !(c as unknown as { _hidden?: boolean })._hidden);
    const hidden = commands.filter((c) => Boolean((c as unknown as { _hidden?: boolean })._hidden));

    const missing = visible
      .map((c) => c.name())
      .filter((name) => !new RegExp("`upshift " + name.replace(/-/g, "\\-") + "(?=[\\s`])").test(readme));
    expect(missing).toEqual([]);

    const leakedHidden = hidden
      .map((c) => c.name())
      .filter((name) => new RegExp("`upshift " + name.replace(/-/g, "\\-") + "(?=[\\s`])").test(readme));
    expect(leakedHidden).toEqual([]);
  });

  it("contains zero dead legacy SaaS domain links in docs, package metadata, action.yml, or CLI source", () => {
    const legacyDomain = new RegExp(`upshiftai` + String.raw`\.dev`, "i");
    const targets = [
      ...DOC_FILES,
      "package.json",
      "action.yml",
      ...globSync("src/**/*.ts", { cwd: ROOT, ignore: ["**/*.test.ts"] }),
    ];
    const deadHits = targets.filter((f) => legacyDomain.test(read(f)));
    expect(deadHits).toEqual([]);
  });
});
