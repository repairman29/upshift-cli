/**
 * Ruby upgrade: bundle update with backup, test, rollback.
 */

import chalk from "chalk";
import ora from "ora";
import { existsSync, mkdirSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig } from "./config.js";
import { reportVerification } from "./verification.js";
import { ensureUpshiftGitignore } from "./backup.js";

export type RubyUpgradeOptions = {
  cwd: string;
  packageName: string;
  toVersion?: string;
  dryRun: boolean;
  yes?: boolean;
  skipTests?: boolean;
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Update the `gem "<packageName>"` declaration in `Gemfile` to pin `toVersion`.
 * Returns `{ content, found: false }` when the gem is not declared in `Gemfile`.
 */
export function updateGemfileConstraint(
  content: string,
  packageName: string,
  toVersion: string
): { content: string; found: boolean } {
  const escaped = escapeRegExp(packageName);
  const declRe = new RegExp(`^(\\s*gem\\s+(["'])${escaped}\\2)(.*)$`);
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  let found = false;

  const lines = content.split(/\r?\n/).map((line) => {
    if (found || /^\s*#/.test(line)) return line;
    const m = declRe.exec(line);
    if (!m) return line;
    found = true;

    const [, prefix, quote, rest] = m;
    // Match optional existing version constraint argument(s): `, "~> 7.0"` or `, ">= 1.0", "< 2.0"`
    const constraintArgRe =
      /^(\s*,\s*(["'])\s*(?:[~><=!]{1,2}\s*)?\d[^"']*\2(?:\s*,\s*(["'])\s*(?:[~><=!]{1,2}\s*)?\d[^"']*\3)*)(.*)$/;
    const cm = constraintArgRe.exec(rest);
    if (cm) {
      const trailing = cm[4] ?? "";
      return `${prefix}, ${quote}${toVersion}${quote}${trailing}`;
    }

    // No version constraint yet: may have `, group: :development` or `# comment` or nothing
    const commentMatch = /^(\s*)(#.*)$/.exec(rest);
    if (commentMatch) {
      return `${prefix}, ${quote}${toVersion}${quote}${commentMatch[1]}${commentMatch[2]}`;
    }
    return `${prefix}, ${quote}${toVersion}${quote}${rest}`;
  });

  return { content: lines.join(eol), found };
}

export function createBackupRuby(cwd: string): string {
  ensureUpshiftGitignore(cwd);
  const backupRoot = path.join(cwd, ".upshift", "backups");
  mkdirSync(backupRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(backupRoot, stamp);
  mkdirSync(backupDir, { recursive: true });

  const files = ["Gemfile", "Gemfile.lock"];
  for (const file of files) {
    const src = path.join(cwd, file);
    if (existsSync(src)) {
      copyFileSync(src, path.join(backupDir, file));
    }
  }
  return backupDir;
}

function findLatestBackup(cwd: string): string | null {
  const backupRoot = path.join(cwd, ".upshift", "backups");
  if (!existsSync(backupRoot)) return null;
  const entries = readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  const latest = entries[0];
  return latest ? path.join(backupRoot, latest) : null;
}

export async function tryRollbackRuby(cwd: string, backupDir?: string): Promise<void> {
  const resolved = backupDir ?? findLatestBackup(cwd);
  if (!resolved) return;

  process.stdout.write(chalk.red("Attempting rollback...\n"));
  const files = ["Gemfile", "Gemfile.lock"];
  for (const file of files) {
    const src = path.join(resolved, file);
    if (existsSync(src)) {
      copyFileSync(src, path.join(cwd, file));
    }
  }

  try {
    await runCommand("bundle", ["install"], cwd);
  } catch {
    process.stdout.write(chalk.red("Rollback bundle install failed. Run bundle install manually.\n"));
  }
}

export async function getTestCommandRuby(cwd: string): Promise<string[] | null> {
  const config = loadConfig(cwd);
  const tc = config.testCommand;
  if (tc) {
    if (Array.isArray(tc)) return tc;
    return (tc as string).trim().split(/\s+/);
  }
  if (existsSync(path.join(cwd, "spec"))) return ["bundle", "exec", "rspec"];
  if (existsSync(path.join(cwd, "test"))) return ["bundle", "exec", "rake", "test"];
  try {
    await runCommand("bundle", ["exec", "rspec", "--version"], cwd, [0, 1]);
    return ["bundle", "exec", "rspec"];
  } catch {
    return ["bundle", "exec", "rake", "test"];
  }
}

export async function runRubyUpgrade(options: RubyUpgradeOptions): Promise<void> {
  const spinner = ora(`Upgrading ${options.packageName} (Ruby)...`).start();
  const explicitTo = options.toVersion && options.toVersion !== "latest" ? options.toVersion : undefined;
  const gemfilePath = path.join(options.cwd, "Gemfile");

  let updatedGemfile: string | null = null;
  if (explicitTo) {
    if (!existsSync(gemfilePath)) {
      spinner.fail("Upgrade failed");
      throw new Error(`No Gemfile found in ${options.cwd}.`);
    }
    const rawGemfile = readFileSync(gemfilePath, "utf8");
    const updated = updateGemfileConstraint(rawGemfile, options.packageName, explicitTo);
    if (!updated.found) {
      spinner.fail("Upgrade failed");
      throw new Error(`Gem "${options.packageName}" is not declared in Gemfile.`);
    }
    updatedGemfile = updated.content;
  }

  if (options.dryRun) {
    spinner.succeed("Dry run complete");
    const lines = ["Package manager: bundler", `Command: bundle update ${options.packageName}`];
    if (explicitTo) {
      lines.push(`Gemfile update: gem "${options.packageName}", "${explicitTo}"`);
    }
    lines.push("Backup: would be created in .upshift/backups", "Tests: bundle exec rspec or config testCommand");
    process.stdout.write(lines.join("\n") + "\n");
    return;
  }

  const backupDir = createBackupRuby(options.cwd);
  try {
    if (updatedGemfile !== null) {
      writeFileSync(gemfilePath, updatedGemfile, "utf8");
    }
    await runCommand("bundle", ["update", options.packageName], options.cwd);
  } catch (err) {
    spinner.fail("Upgrade failed");
    await tryRollbackRuby(options.cwd, backupDir);
    throw err;
  }

  const testCmd = await getTestCommandRuby(options.cwd);
  let testsPassed = false;
  if (!options.skipTests && testCmd?.length) {
    process.stdout.write(chalk.gray("Running tests...\n"));
    try {
      await runCommand(testCmd[0], testCmd.slice(1), options.cwd);
      testsPassed = true;
      process.stdout.write(chalk.green("Tests passed.\n"));
    } catch {
      process.stdout.write(chalk.red("Tests failed. Rolling back.\n"));
      await tryRollbackRuby(options.cwd, backupDir);
      throw new Error("Tests failed after upgrade");
    }
  } else if (!options.skipTests) {
    process.stdout.write(chalk.gray("No test command configured. Skipping tests.\n"));
  }

  const { emitAuditEvent } = await import("./audit-log.js");
  await emitAuditEvent("upgrade", "package", options.packageName, {
    ecosystem: "ruby",
    outcome: testsPassed ? "success" : "unverified",
  });

  const reason = options.skipTests ? "tests skipped with --skip-tests" : "no test command configured";
  reportVerification(spinner, testsPassed, reason);
}
