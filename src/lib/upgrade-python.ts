/**
 * Python upgrade: pip/poetry upgrade with backup, test, rollback.
 */

import chalk from "chalk";
import ora from "ora";
import { existsSync, mkdirSync, readFileSync, copyFileSync, readdirSync, writeFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig } from "./config.js";
import { reportVerification } from "./verification.js";
import { hasPytestConfig, isPoetryProject } from "./python-manifest.js";
import { isOnPath } from "./which.js";
import { ensureUpshiftGitignore } from "./backup.js";
import { fetchWithTimeout } from "./http.js";
import { getUserAgent } from "./version.js";

export type PythonUpgradeOptions = {
  cwd: string;
  packageName: string;
  toVersion?: string;
  dryRun: boolean;
  yes?: boolean;
  skipTests?: boolean;
};

const REQUIREMENTS_FILES = ["requirements.txt", "requirements-dev.txt"] as const;

function normalizePyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, "-");
}

/**
 * Poetry only when the project is a Poetry project (poetry.lock or [tool.poetry]) AND poetry is
 * installed. A bare pyproject.toml is PEP 621 / hatch / uv / setuptools just as often.
 */
export function detectPythonPackageManager(cwd: string): "pip" | "poetry" {
  return isPoetryProject(cwd) && isOnPath("poetry") ? "poetry" : "pip";
}

/** The command (argv) that upgrades `packageName`, honouring an explicit target version. */
export function buildPythonUpgradeCommand(
  pm: "pip" | "poetry",
  packageName: string,
  targetVersion: string | null,
  reqFile = "requirements.txt"
): string[] {
  if (pm === "poetry") {
    return targetVersion ? ["poetry", "add", `${packageName}@^${targetVersion}`] : ["poetry", "update", packageName];
  }
  return ["pip", "install", "-r", reqFile];
}

/**
 * Update pinned/range requirement lines for `packageName` in a requirements.txt-style file.
 * Preserves extras (`pkg[extra]`), markers (`; python_version >= "3.11"`), and inline `# comments`.
 */
export function updateRequirementsContent(
  content: string,
  packageName: string,
  targetVersion: string
): { content: string; updated: boolean } {
  const wanted = normalizePyName(packageName);
  let updated = false;
  const lines = content.split(/\r?\n/);
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  let inContinuation = false;

  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    const continuesNext = trimmed.endsWith("\\") && !trimmed.startsWith("#");
    if (inContinuation) {
      inContinuation = continuesNext;
      return line;
    }
    inContinuation = continuesNext;

    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("-")) return line;

    const codePart = line.replace(/\s*#.*$/, "");
    const mName = /^\s*([A-Za-z0-9_.-]+)(\[[^\]]+\])?/.exec(codePart);
    if (!mName || normalizePyName(mName[1]) !== wanted) return line;

    if (continuesNext || /(?:^|\s)--hash(?:=|\s)/.test(codePart)) {
      throw new Error(
        `Cannot safely rewrite hashed or multi-line backslash-continued requirement for "${packageName}"; regenerate hashes with pip-compile or uv pip compile.`
      );
    }

    const m = /^(\s*)([A-Za-z0-9_.-]+)(\[[^\]]+\])?(\s*(?:~=|==|>=|<=|!=|>|<)[^;#]*?)?(\s*;[^#]*?)?(\s*#.*)?$/.exec(
      line
    );
    if (!m) return line;
    const [, indent, rawName, extras = "", rawSpec = "", marker = "", comment = ""] = m;

    updated = true;
    const specTrim = rawSpec.trim();
    let newSpec = `==${targetVersion}`;
    if (specTrim.startsWith("~=")) {
      newSpec = `~=${targetVersion}`;
    } else if (specTrim.startsWith(">=") && !specTrim.includes("<")) {
      newSpec = `>=${targetVersion}`;
    }
    return `${indent}${rawName}${extras}${newSpec}${marker}${comment}`;
  });

  return { content: rewritten.join(eol), updated };
}

function findMatchingRequirementsFiles(cwd: string, packageName: string): string[] {
  const wanted = normalizePyName(packageName);
  const matched: string[] = [];
  for (const rel of REQUIREMENTS_FILES) {
    const full = path.join(cwd, rel);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("-")) continue;
      const m = /^([A-Za-z0-9_.-]+)/.exec(trimmed);
      if (m && normalizePyName(m[1]) === wanted) {
        matched.push(rel);
        break;
      }
    }
  }
  return matched;
}

export function createBackupPython(cwd: string): string {
  ensureUpshiftGitignore(cwd);
  const backupRoot = path.join(cwd, ".upshift", "backups");
  mkdirSync(backupRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(backupRoot, stamp);
  mkdirSync(backupDir, { recursive: true });

  const files = ["pyproject.toml", "poetry.lock", "requirements.txt", "requirements-dev.txt"];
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

export async function tryRollbackPython(cwd: string, backupDir?: string): Promise<void> {
  const resolved = backupDir ?? findLatestBackup(cwd);
  if (!resolved) return;

  process.stdout.write(chalk.red("Attempting rollback...\n"));
  const files = ["pyproject.toml", "poetry.lock", "requirements.txt", "requirements-dev.txt"];
  for (const file of files) {
    const src = path.join(resolved, file);
    if (existsSync(src)) {
      copyFileSync(src, path.join(cwd, file));
    }
  }

  const pm = detectPythonPackageManager(cwd);
  if (pm === "poetry") {
    try {
      await runCommand("poetry", ["install"], cwd);
    } catch {
      process.stdout.write(chalk.red("Rollback poetry install failed. Run poetry install manually.\n"));
    }
  } else {
    for (const reqFile of REQUIREMENTS_FILES) {
      if (!existsSync(path.join(cwd, reqFile))) continue;
      try {
        await runCommand("pip", ["install", "-r", reqFile], cwd);
      } catch {
        process.stdout.write(chalk.red(`Rollback pip install failed. Run pip install -r ${reqFile} manually.\n`));
      }
    }
  }
}

/** Latest version on the index, via `pip index versions` or PyPI JSON API (null when offline / unknown). */
async function getLatestVersionPip(packageName: string, cwd: string): Promise<string | null> {
  try {
    const result = await runCommand("pip", ["index", "versions", packageName], cwd, [0, 1]);
    const m = result.stdout.match(/LATEST:\s*(\S+)/) ?? result.stdout.match(/\((\d+\.\d+\.\d+[^)]*)\)/);
    if (m) return m[1];
  } catch {
    // fall back to PyPI JSON API
  }
  try {
    const res = await fetchWithTimeout(
      `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`,
      { headers: { Accept: "application/json", "User-Agent": getUserAgent() } },
      5_000
    );
    if (res.ok) {
      const data = (await res.json()) as { info?: { version?: string } };
      if (typeof data.info?.version === "string" && data.info.version.trim()) {
        return data.info.version.trim();
      }
    }
  } catch {
    // offline
  }
  return null;
}

/**
 * Test command for a Python project, or null when none can be run.
 */
export function getTestCommandPython(cwd: string): string[] | null {
  const config = loadConfig(cwd);
  const tc = config.testCommand;
  if (tc) {
    if (Array.isArray(tc)) return tc;
    return (tc as string).trim().split(/\s+/);
  }
  const hasTests = hasPytestConfig(cwd) || existsSync(path.join(cwd, "tests")) || existsSync(path.join(cwd, "test"));
  if (hasTests) {
    if (detectPythonPackageManager(cwd) === "poetry") return ["poetry", "run", "pytest"];
    if (isOnPath("pytest")) return ["pytest"];
  }
  const makefile = path.join(cwd, "Makefile");
  if (existsSync(makefile) && isOnPath("make")) {
    try {
      if (/^test\s*:/m.test(readFileSync(makefile, "utf8"))) return ["make", "test"];
    } catch {
      // unreadable Makefile: no test command
    }
  }
  return null;
}

export async function runPythonUpgrade(options: PythonUpgradeOptions): Promise<void> {
  if (existsSync(path.join(options.cwd, "uv.lock"))) {
    throw new Error(
      `uv projects are currently supported for scan; run 'uv lock --upgrade-package ${options.packageName}' to upgrade`
    );
  }

  const spinner = ora(`Upgrading ${options.packageName} (Python)...`).start();
  const pm = detectPythonPackageManager(options.cwd);
  const target = options.toVersion ?? "latest";

  let existingReqFiles: string[] = [];
  let matchedReqFiles: string[] = [];
  if (pm === "pip") {
    existingReqFiles = REQUIREMENTS_FILES.filter((f) => existsSync(path.join(options.cwd, f)));
    if (existingReqFiles.length === 0) {
      spinner.fail("Upgrade failed");
      throw new Error(
        `Cannot upgrade Python package with pip: no editable requirements.txt or requirements-dev.txt found in ${options.cwd}.`
      );
    }
    matchedReqFiles = findMatchingRequirementsFiles(options.cwd, options.packageName);
    if (matchedReqFiles.length === 0) {
      spinner.fail("Upgrade failed");
      throw new Error(`Package "${options.packageName}" is not declared in ${existingReqFiles.join(" or ")}.`);
    }
  }

  let targetVersion: string | null = target === "latest" ? null : target;
  if (target === "latest" && pm === "pip") {
    targetVersion = await getLatestVersionPip(options.packageName, options.cwd);
    if (!targetVersion && !options.dryRun) {
      spinner.fail("Upgrade failed");
      throw new Error(
        `Could not resolve latest version for "${options.packageName}". Pass an explicit version with --to <version>.`
      );
    }
  }

  const cmd =
    pm === "poetry"
      ? buildPythonUpgradeCommand("poetry", options.packageName, targetVersion)
      : buildPythonUpgradeCommand("pip", options.packageName, targetVersion, matchedReqFiles[0]);

  if (options.dryRun) {
    spinner.succeed("Dry run complete");
    const lines = [`Package manager: ${pm}`, `Command: ${cmd.join(" ")}`];
    if (pm === "pip") {
      lines.push(
        `Manifest update: ${matchedReqFiles.join(", ")} (${options.packageName} -> ${targetVersion ?? "latest"})`
      );
    }
    lines.push("Backup: would be created in .upshift/backups", "Tests: pytest or config testCommand");
    process.stdout.write(lines.join("\n") + "\n");
    return;
  }

  const backupDir = createBackupPython(options.cwd);
  try {
    if (pm === "pip") {
      for (const reqFile of matchedReqFiles) {
        const fullPath = path.join(options.cwd, reqFile);
        const currentText = readFileSync(fullPath, "utf8");
        const { content: nextText, updated } = updateRequirementsContent(
          currentText,
          options.packageName,
          targetVersion!
        );
        if (!updated) {
          throw new Error(`Could not update "${options.packageName}" in ${reqFile}.`);
        }
        writeFileSync(fullPath, nextText, "utf8");
      }
      for (const reqFile of matchedReqFiles) {
        await runCommand("pip", ["install", "-r", reqFile], options.cwd);
      }
    } else {
      await runCommand(cmd[0], cmd.slice(1), options.cwd);
    }
  } catch (err) {
    spinner.fail("Upgrade failed");
    await tryRollbackPython(options.cwd, backupDir);
    throw err;
  }

  const testCmd = getTestCommandPython(options.cwd);
  let testsPassed = false;
  if (!options.skipTests && testCmd && testCmd.length > 0) {
    process.stdout.write(chalk.gray("Running tests...\n"));
    try {
      await runCommand(testCmd[0], testCmd.slice(1), options.cwd);
      testsPassed = true;
      process.stdout.write(chalk.green("Tests passed.\n"));
    } catch {
      process.stdout.write(chalk.red("Tests failed. Rolling back.\n"));
      await tryRollbackPython(options.cwd, backupDir);
      throw new Error("Tests failed after upgrade");
    }
  } else if (!options.skipTests) {
    process.stdout.write(chalk.gray("No test command configured. Skipping tests.\n"));
  }

  const { emitAuditEvent } = await import("./audit-log.js");
  await emitAuditEvent("upgrade", "package", options.packageName, {
    ecosystem: "python",
    outcome: testsPassed ? "success" : "unverified",
  });

  const reason = options.skipTests ? "tests skipped with --skip-tests" : "no test command configured";
  reportVerification(spinner, testsPassed, reason);
}
