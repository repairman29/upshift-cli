/**
 * Python upgrade: pip/poetry upgrade with backup, test, rollback.
 */

import chalk from "chalk";
import ora from "ora";
import { existsSync, mkdirSync, readFileSync, copyFileSync, readdirSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig } from "./config.js";
import { reportVerification } from "./verification.js";
import { hasPytestConfig, isPoetryProject } from "./python-manifest.js";
import { isOnPath } from "./which.js";

export type PythonUpgradeOptions = {
  cwd: string;
  packageName: string;
  toVersion?: string;
  dryRun: boolean;
  yes?: boolean;
  skipTests?: boolean;
};

/**
 * Poetry only when the project is a Poetry project (poetry.lock or [tool.poetry]) AND poetry is
 * installed. A bare pyproject.toml is PEP 621 / hatch / uv / setuptools just as often.
 * Synchronous PATH lookup: the previous un-awaited `runCommand("poetry", ...)` probe could never
 * fail inside try/catch (so pip projects were treated as poetry) and leaked an unhandled
 * rejection (spawn ENOENT) when poetry was not installed.
 */
export function detectPythonPackageManager(cwd: string): "pip" | "poetry" {
  return isPoetryProject(cwd) && isOnPath("poetry") ? "poetry" : "pip";
}

/** The command (argv) that upgrades `packageName`, honouring an explicit target version. */
export function buildPythonUpgradeCommand(
  pm: "pip" | "poetry",
  packageName: string,
  targetVersion: string | null
): string[] {
  if (pm === "poetry") {
    // `poetry update` never moves past the pyproject constraint, so it silently ignored --to.
    return targetVersion ? ["poetry", "add", `${packageName}@^${targetVersion}`] : ["poetry", "update", packageName];
  }
  return ["pip", "install", "-U", targetVersion ? `${packageName}==${targetVersion}` : packageName];
}

export function createBackupPython(cwd: string): string {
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
  const entries = readdirSync(backupRoot).sort().reverse();
  const latest = entries[0];
  return latest ? path.join(backupRoot, latest) : null;
}

function tryRollbackPython(cwd: string, backupDir?: string): void {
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
    runCommand("poetry", ["install"], cwd).catch(() => {
      process.stdout.write(chalk.red("Rollback poetry install failed. Run poetry install manually.\n"));
    });
  } else if (existsSync(path.join(cwd, "requirements.txt"))) {
    runCommand("pip", ["install", "-r", "requirements.txt"], cwd).catch(() => {
      process.stdout.write(chalk.red("Rollback pip install failed. Run pip install -r requirements.txt manually.\n"));
    });
  }
}

/** Latest version on the index, via `pip index versions` (null when offline / unknown). */
async function getLatestVersionPip(packageName: string, cwd: string): Promise<string | null> {
  try {
    const result = await runCommand("pip", ["index", "versions", packageName], cwd, [0, 1]);
    const m = result.stdout.match(/LATEST:\s*(\S+)/) ?? result.stdout.match(/\((\d+\.\d+\.\d+[^)]*)\)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Test command for a Python project, or null when none can be run. Never spawns: the old
 * un-awaited `pytest --version` probe always "succeeded", so a missing pytest made a good
 * upgrade fail its tests (spawn ENOENT) and roll back. Also requires a real pytest signal, since
 * `pytest` with nothing to collect exits 5 and would likewise trigger a rollback.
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
  const spinner = ora(`Upgrading ${options.packageName} (Python)...`).start();
  const pm = detectPythonPackageManager(options.cwd);
  const target = options.toVersion ?? "latest";

  let targetVersion: string | null = target === "latest" ? null : target;
  // poetry with no explicit --to: `poetry update` resolves the newest allowed version itself.
  if (target === "latest" && pm === "pip") {
    targetVersion = await getLatestVersionPip(options.packageName, options.cwd);
  }
  const cmd = buildPythonUpgradeCommand(pm, options.packageName, targetVersion);

  if (options.dryRun) {
    // Dry run must not touch the working tree (previously it created a backup directory).
    spinner.succeed("Dry run complete");
    process.stdout.write(
      [
        `Package manager: ${pm}`,
        `Command: ${cmd.join(" ")}`,
        "Backup: would be created in .upshift/backups",
        "Tests: pytest or config testCommand",
      ].join("\n") + "\n"
    );
    return;
  }

  const backupDir = createBackupPython(options.cwd);
  try {
    await runCommand(cmd[0], cmd.slice(1), options.cwd);
  } catch (err) {
    spinner.fail("Upgrade failed");
    tryRollbackPython(options.cwd, backupDir);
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
      tryRollbackPython(options.cwd, backupDir);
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

export { tryRollbackPython };
