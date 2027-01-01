import chalk from "chalk";
import ora from "ora";
import { existsSync, readdirSync, rmSync } from "fs";
import path from "path";
import { select, confirm } from "@inquirer/prompts";
import { reinstallDependencies, resolvePackageManager } from "./package-manager.js";
import {
  describeBackupFiles,
  describeBackupUpgrade,
  findDirtyRestoreTargets,
  readManifest,
  restoreAfterReinstall,
  restoreBackupFiles,
} from "./backup.js";
import { backupPeerConflicts, findConsistentBackup, formatPeerConflict } from "./rollback-peers.js";

export type RollbackOptions = {
  cwd: string;
  interactive?: boolean;
  all?: boolean;
  yes?: boolean;
  force?: boolean;
};

type BackupInfo = {
  timestamp: string;
  date: Date;
  path: string;
  files: string[];
  /** The upgrade this backup was taken before, e.g. "react 18.3.1 → 19.3.1" (newer backups only). */
  upgrade: string | null;
};

export async function runRollback(options: RollbackOptions): Promise<void> {
  const backupRoot = path.join(options.cwd, ".upshift", "backups");

  if (!existsSync(backupRoot)) {
    console.log(chalk.yellow("No backups found."));
    console.log(chalk.gray("Backups are created automatically when you run `upshift upgrade`."));
    return;
  }

  const backups = getBackups(backupRoot);

  if (backups.length === 0) {
    console.log(chalk.yellow("No backups found."));
    return;
  }

  // List mode
  if (!options.interactive && !options.all) {
    // Default: rollback to most recent
    let latest = backups[0];

    if (options.yes || options.force) {
      const target = await choosePeerSafeBackup(backups, 0, { prompt: false });
      if (target === null) return;
      latest = backups[target];
      console.log(
        chalk.gray(
          `Restoring ${target === 0 ? "latest " : ""}backup (${formatDate(latest.date)})${undoLabel(backups.slice(0, target + 1))}...`
        )
      );
      await restoreBackup(options.cwd, latest);
      return;
    }

    const dirtyDefault = findDirtyRestoreTargets(options.cwd, latest.path, undonePackages(backups.slice(0, 1)));
    if (dirtyDefault.length > 0 && !process.stdin.isTTY) {
      console.error(
        chalk.yellow(
          `Refusing to overwrite modified or uncommitted files (${dirtyDefault.join(", ")}) without --yes or --force.`
        )
      );
      process.exit(1);
    }

    if (!process.stdin.isTTY) {
      console.log(chalk.yellow("Non-interactive terminal: cannot prompt for confirmation."));
      console.log(chalk.gray("Run `upshift rollback --yes` to restore the latest backup without a prompt."));
      process.exit(1);
    }

    console.log(chalk.bold("\nAvailable backups:\n"));
    for (let i = 0; i < Math.min(backups.length, 5); i++) {
      const b = backups[i];
      const marker = i === 0 ? chalk.green(" (latest)") : "";
      console.log(`  ${i + 1}. ${formatDate(b.date)}${marker}${b.upgrade ? chalk.gray(` - before ${b.upgrade}`) : ""}`);
      console.log(chalk.gray(`     Files: ${b.files.join(", ")}`));
    }

    if (backups.length > 5) {
      console.log(chalk.gray(`\n  ... and ${backups.length - 5} more`));
    }

    console.log("");
    if (backupPeerConflicts(latest.path).length > 0) {
      const target = await choosePeerSafeBackup(backups, 0, { prompt: true });
      if (target === null) return;
      await restoreBackup(options.cwd, backups[target]);
      return;
    }

    if (dirtyDefault.length > 0) {
      console.log(
        chalk.yellow(
          `Warning: restoring this backup will overwrite local/uncommitted changes in: ${dirtyDefault.join(", ")}`
        )
      );
    }

    const proceed = await confirm({
      message:
        dirtyDefault.length > 0
          ? `Overwrite changes in ${dirtyDefault.join(", ")} and rollback to ${formatDate(latest.date)}?`
          : `Rollback to ${formatDate(latest.date)}?`,
      default: dirtyDefault.length === 0,
    });

    if (!proceed) {
      console.log(chalk.gray("\nCancelled.\n"));
      return;
    }

    await restoreBackup(options.cwd, latest);
    return;
  }

  // Interactive mode - let user choose
  if (options.interactive) {
    const choices = backups.slice(0, 10).map((b, i) => ({
      name: `${formatDate(b.date)}${b.upgrade ? ` (before ${b.upgrade})` : ""} - ${b.files.join(", ")}`,
      value: i,
    }));

    const selected = await select({
      message: "Select a backup to restore:",
      choices,
    });

    // The user picked this backup explicitly: offer a consistent one, but restore their pick if they decline.
    const target = await choosePeerSafeBackup(backups, selected, { prompt: true, fallbackToStart: true });
    if (target === null) return;
    const picked = backups[target];
    if (!options.yes && !options.force) {
      const dirtyInteractive = findDirtyRestoreTargets(
        options.cwd,
        picked.path,
        undonePackages(backups.slice(0, target + 1))
      );
      if (dirtyInteractive.length > 0) {
        console.log(
          chalk.yellow(
            `Warning: restoring this backup will overwrite local/uncommitted changes in: ${dirtyInteractive.join(", ")}`
          )
        );
        const ok = await confirm({
          message: `Overwrite changes in ${dirtyInteractive.join(", ")} and restore backup?`,
          default: false,
        });
        if (!ok) {
          console.log(chalk.gray("\nCancelled.\n"));
          return;
        }
      }
    }
    await restoreBackup(options.cwd, picked);
    return;
  }

  // All mode - clear all backups
  if (options.all) {
    console.log(chalk.bold(`\nThis will delete ${backups.length} backups.\n`));

    const proceed = await confirm({
      message: "Are you sure?",
      default: false,
    });

    if (!proceed) {
      console.log(chalk.gray("\nCancelled.\n"));
      return;
    }

    const spinner = ora("Cleaning up backups...").start();

    try {
      rmSync(backupRoot, { recursive: true, force: true });
      spinner.succeed(`Deleted ${backups.length} backups`);
    } catch (error) {
      spinner.fail("Failed to delete backups");
      throw error;
    }
    return;
  }
}

function getBackups(backupRoot: string): BackupInfo[] {
  const entries = readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();

  return entries.map((timestamp) => {
    const backupPath = path.join(backupRoot, timestamp);
    const files = describeBackupFiles(backupPath);

    // Parse timestamp: 2024-01-15T10-30-00-000Z
    const date = new Date(
      timestamp.replace(/-/g, (m, i) => (i < 10 ? "-" : i < 13 ? "T" : i < 19 ? ":" : ".")).slice(0, -1) + "Z"
    );

    return {
      timestamp,
      date: isNaN(date.getTime()) ? new Date() : date,
      path: backupPath,
      files,
      upgrade: describeBackupUpgrade(backupPath),
    };
  });
}

function undonePackages(restoredThrough: BackupInfo[]): Set<string> {
  const pkgs = new Set<string>();
  for (const b of restoredThrough) {
    const pkg = readManifest(b.path)?.upgrade?.package;
    if (pkg) pkgs.add(pkg);
  }
  return pkgs;
}

/** ", undoing a; b" for the upgrades the given backups (newest first) were taken before. */
function undoLabel(restoredThrough: BackupInfo[]): string {
  const upgrades = restoredThrough.map((b) => b.upgrade).filter((u): u is string => Boolean(u));
  return upgrades.length ? `, undoing ${upgrades.join("; ")}` : "";
}

/**
 * Pick the backup to restore, starting from `backups[start]`. If restoring it would leave locked peer
 * dependencies unsatisfied (e.g. react@19 + react-dom@18 after upgrading the two one at a time), move
 * to the newest older backup that is consistent, so the rollback undoes the coupled upgrades together.
 * Returns the index to restore, or null when the user cancels.
 */
async function choosePeerSafeBackup(
  backups: BackupInfo[],
  start: number,
  opts: { prompt: boolean; fallbackToStart?: boolean }
): Promise<number | null> {
  const conflicts = backupPeerConflicts(backups[start].path);
  if (conflicts.length === 0) return start;

  const at = backups[start];
  console.log(
    chalk.yellow(
      `\nThe backup from ${formatDate(at.date)}${at.upgrade ? ` (before ${at.upgrade})` : ""} has mismatched peer dependencies, so \`npm install\` would fail after restoring it:`
    )
  );
  for (const c of conflicts) console.log(chalk.yellow(`  - ${formatPeerConflict(c)}`));
  console.log(
    chalk.gray("  This happens when peer-coupled packages (e.g. react and react-dom) were upgraded one at a time.")
  );

  const paths = backups.map((b) => b.path);
  const consistent = findConsistentBackup(paths, start + 1);
  if (consistent === null) {
    console.log(chalk.yellow("  No older backup is consistent either; restoring the selected backup anyway.\n"));
    return start;
  }

  const target = backups[consistent];
  const undone = backups
    .slice(0, consistent + 1)
    .map((b) => b.upgrade)
    .filter((u): u is string => Boolean(u));
  console.log(
    chalk.cyan(
      `  The backup from ${formatDate(target.date)}${target.upgrade ? ` (before ${target.upgrade})` : ""} is consistent.` +
        (undone.length ? ` Restoring it undoes: ${undone.join("; ")}.` : "")
    )
  );

  if (!opts.prompt) return consistent;

  const proceed = await confirm({ message: `Rollback to ${formatDate(target.date)} instead?`, default: true });
  if (proceed) return consistent;
  if (opts.fallbackToStart) return start;
  console.log(chalk.gray("\nCancelled. Run `upshift rollback -i` to pick a specific backup.\n"));
  return null;
}

function formatDate(date: Date): string {
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;

  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}

async function restoreBackup(cwd: string, backup: BackupInfo): Promise<void> {
  const spinner = ora("Restoring backup...").start();

  try {
    // Copy files back (atomic per file; files created after the backup are removed)
    const result = restoreBackupFiles(cwd, backup.path);
    if (result.restored.length === 0 && result.removed.length === 0) {
      const why = result.skipped.map((s) => `${s.path}: ${s.reason}`).join("; ");
      throw new Error(`Nothing could be restored from ${backup.path}${why ? ` (${why})` : ""}`);
    }

    spinner.text = "Reinstalling dependencies...";

    // Reinstall. Files are already restored at this point, so a failed reinstall is reported
    // with a manual next step instead of failing the rollback outright.
    let reinstallError: string | null = null;
    const touchesNode = [...result.restored, ...result.removed].some((f) =>
      /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/.test(f)
    );
    let pmName = "npm";
    if (touchesNode) {
      try {
        const pm = resolvePackageManager(cwd).pm;
        pmName = pm;
        await reinstallDependencies(cwd, pm);
      } catch (err) {
        reinstallError = err instanceof Error ? err.message : String(err);
      }
      const drift = restoreAfterReinstall(cwd, backup.path);
      if (drift.length > 0) reinstallError ??= `The reinstall changed ${drift.join(", ")}`;
    }

    if (reinstallError) {
      spinner.warn("Files restored; reinstall failed");
      console.log(chalk.yellow(`  ${reinstallError}`));
      console.log(chalk.yellow(`  Run \`${pmName} install\` manually to resync node_modules.`));
      process.exitCode = 1;
    } else {
      spinner.succeed("Rollback complete");
    }

    console.log(chalk.green(`\n✔ Restored to ${formatDate(backup.date)}`));
    if (result.restored.length) console.log(chalk.gray("  Files restored: " + result.restored.join(", ")));
    if (result.removed.length)
      console.log(chalk.gray("  Files removed (created after backup): " + result.removed.join(", ")));
    for (const s of result.skipped) console.log(chalk.yellow(`  Skipped ${s.path}: ${s.reason}`));
    console.log("");
  } catch (error) {
    spinner.fail("Rollback failed");
    throw error;
  }
}

export async function listBackups(cwd: string): Promise<void> {
  const backupRoot = path.join(cwd, ".upshift", "backups");

  if (!existsSync(backupRoot)) {
    console.log(chalk.yellow("No backups found."));
    return;
  }

  const backups = getBackups(backupRoot);

  if (backups.length === 0) {
    console.log(chalk.yellow("No backups found."));
    return;
  }

  console.log(chalk.bold(`\n📦 ${backups.length} backup${backups.length === 1 ? "" : "s"} available:\n`));

  for (const backup of backups) {
    console.log(
      `  ${chalk.cyan(formatDate(backup.date))}${backup.upgrade ? chalk.gray(` - before ${backup.upgrade}`) : ""}`
    );
    console.log(chalk.gray(`    ${backup.files.join(", ")}`));
    console.log(chalk.gray(`    ${backup.path}`));
    console.log("");
  }

  console.log(chalk.gray("Run `upshift rollback` to restore the latest backup."));
  console.log(chalk.gray("Run `upshift rollback -i` to select a specific backup.\n"));
}
