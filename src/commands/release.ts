/**
 * upshift release
 *
 * Generate a CHANGELOG entry from git history since the last tag.
 * Groups commits by type (feat, fix, chore, etc.) and outputs
 * formatted Markdown ready for CHANGELOG.md or a GitHub release.
 */
import { Command } from "commander";
import chalk, { chalkStderr } from "chalk";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import "../lib/color.js";

export interface Commit {
  hash: string;
  type: string;
  scope?: string;
  message: string;
  breaking: boolean;
}

const TYPE_ORDER = ["feat", "fix", "perf", "refactor", "docs", "chore", "ci", "test", "build", "style", "revert"];
const TYPE_LABELS: Record<string, string> = {
  feat: "Features",
  fix: "Bug Fixes",
  perf: "Performance",
  refactor: "Refactoring",
  docs: "Documentation",
  chore: "Chores",
  ci: "CI",
  test: "Tests",
  build: "Build",
  style: "Style",
  revert: "Reverts",
};

/** Parse one `hash|||subject` line from {@link gitLogRange} as a Conventional Commit. */
export function parseCommitLine(line: string): Commit {
  const [hash, ...subjectParts] = line.split("|||");
  const subject = subjectParts.join("|||").trim();
  const shortHash = hash.trim().slice(0, 7);

  // Conventional Commits: type(scope)!: message
  const match = subject.match(/^(\w+)(\(([^)]+)\))?(!)?\s*:\s*(.+)$/);
  if (match) {
    const [, type, , scope, bang, message] = match;
    return { hash: shortHash, type: type.toLowerCase(), scope, message, breaking: !!bang };
  }
  // Non-conventional commit — categorize as chore
  return { hash: shortHash, type: "chore", message: subject, breaking: false };
}

/**
 * Make free text safe for a Markdown list item without destroying intended formatting: `<` and `>`
 * outside inline code spans become entities (so `add <Select> prop` isn't swallowed as an HTML tag
 * by GitHub), and a leading `#` or `>` can't turn the bullet into a heading/quote. Backtick code
 * spans are left untouched.
 */
export function escapeMarkdownInline(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/</g, "&lt;").replace(/>/g, "&gt;")))
    .join("");
}

function renderCommit(c: Commit): string {
  const scope = c.scope ? `**${escapeMarkdownInline(c.scope)}:** ` : "";
  return `- ${scope}${escapeMarkdownInline(c.message)} ([${c.hash}])`;
}

/** Render the CHANGELOG Markdown section for a list of parsed commits. */
export function renderReleaseMarkdown(version: string, date: string, commits: Commit[]): string {
  const lines: string[] = [];
  lines.push(`## ${version} (${date})`);
  lines.push("");

  const breaking = commits.filter((c) => c.breaking);
  if (breaking.length > 0) {
    lines.push("### ⚠ Breaking Changes");
    lines.push("");
    for (const c of breaking) lines.push(renderCommit(c));
    lines.push("");
  }

  const grouped = new Map<string, Commit[]>();
  for (const commit of commits) {
    if (commit.breaking) continue; // already listed under Breaking Changes
    if (!grouped.has(commit.type)) grouped.set(commit.type, []);
    grouped.get(commit.type)!.push(commit);
  }

  const orderedTypes = [...TYPE_ORDER, ...[...grouped.keys()].filter((t) => !TYPE_ORDER.includes(t))];
  for (const type of orderedTypes) {
    const typeCommits = grouped.get(type);
    // Skip empty groups — previously a type whose commits were all breaking still printed a bare
    // "### Features" heading with no bullets under it.
    if (!typeCommits?.length) continue;
    if (type === "chore" && typeCommits.every((c) => c.message.includes("Co-Authored"))) continue;

    const label = TYPE_LABELS[type] ?? type.charAt(0).toUpperCase() + type.slice(1);
    lines.push(`### ${label}`);
    lines.push("");
    for (const c of typeCommits) lines.push(renderCommit(c));
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * `git log <from>..<to>` as "hash|||subject" lines. Refs are passed as a single argv entry with no
 * shell: tag names may legally contain `;`, `$`, `|` and backticks, so interpolating them into a
 * shell command (as this used to) let a crafted tag run arbitrary commands. Refs starting with "-"
 * are rejected so they can't be read as git options.
 */
export function gitLogRange(cwd: string, fromRef: string, toRef: string): string {
  for (const ref of [fromRef, toRef]) {
    if (!ref || ref.startsWith("-")) throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
  return execFileSync("git", ["log", `${fromRef}..${toRef}`, "--format=%H|||%s"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  })
    .toString()
    .trim();
}

export function releaseCommand(): Command {
  return new Command("release")
    .description("Generate a CHANGELOG entry from git commits since last tag")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--from <tag>", "Start from this tag/commit (default: last tag)")
    .option("--to <ref>", "End at this ref (default: HEAD)")
    .option("--version <ver>", "Version label for the heading (default: auto-detect from package.json)")
    .option("--output <file>", "Prepend to file instead of stdout (e.g. CHANGELOG.md)")
    .option("--json", "Output as JSON")
    .action(async (options) => {
      const cwd = path.resolve(options.cwd);

      try {
        // Determine range
        const toRef = options.to ?? "HEAD";
        let fromRef = options.from;
        if (!fromRef) {
          try {
            fromRef = execFileSync("git", ["describe", "--tags", "--abbrev=0", "HEAD^"], {
              cwd,
              stdio: ["pipe", "pipe", "pipe"],
            })
              .toString()
              .trim();
          } catch {
            // No previous tag — use first commit
            try {
              fromRef = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
                cwd,
                stdio: ["pipe", "pipe", "pipe"],
              })
                .toString()
                .trim();
            } catch {
              console.error(chalk.red("Not a git repository or no commits found."));
              process.exit(1);
            }
          }
        }

        // Determine version
        let version = options.version;
        if (!version) {
          try {
            const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
            version = `v${pkg.version}`;
          } catch {
            version = "Unreleased";
          }
        }

        // Get commits in range
        const logOutput = gitLogRange(cwd, fromRef, toRef);

        if (!logOutput) {
          if (options.json) {
            // Keep `--json` output parseable even for an empty range (was plain text on stdout).
            process.stdout.write(
              JSON.stringify(
                { version, from: fromRef, to: toRef, total: 0, breaking: 0, commits: [], grouped: {} },
                null,
                2
              ) + "\n"
            );
            return;
          }
          console.log(chalk.gray(`No commits found between ${fromRef} and ${toRef}.`));
          return;
        }

        const commits: Commit[] = logOutput.split("\n").filter(Boolean).map(parseCommitLine);

        // Group by type
        const grouped = new Map<string, Commit[]>();
        const breaking: Commit[] = commits.filter((c) => c.breaking);

        for (const commit of commits) {
          if (!grouped.has(commit.type)) grouped.set(commit.type, []);
          grouped.get(commit.type)!.push(commit);
        }

        if (options.json) {
          process.stdout.write(
            JSON.stringify(
              {
                version,
                from: fromRef,
                to: toRef,
                total: commits.length,
                breaking: breaking.length,
                commits,
                grouped: Object.fromEntries([...grouped.entries()].map(([k, v]) => [k, v.length])),
              },
              null,
              2
            ) + "\n"
          );
          return;
        }

        const markdown = renderReleaseMarkdown(version, new Date().toISOString().slice(0, 10), commits);

        if (options.output) {
          const outPath = path.resolve(options.output);
          let existing = "";
          try {
            existing = fs.readFileSync(outPath, "utf8");
          } catch {
            /* new file */
          }
          fs.writeFileSync(outPath, markdown + "\n" + existing, "utf8");
          console.log(chalk.green(`✔ Prepended changelog entry to ${outPath}`));
          console.log(chalk.gray(`  Version: ${version} · ${commits.length} commits · ${breaking.length} breaking`));
        } else {
          process.stdout.write(markdown + "\n");
        }

        // Human summary to stderr (so stdout stays clean for piping)
        if (!options.output) {
          process.stderr.write(
            chalkStderr.gray(`\n  ${commits.length} commits · ${breaking.length} breaking · from ${fromRef}\n\n`)
          );
        }
      } catch (err) {
        console.error(chalk.red("Release generation failed:"), err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
