import chalk from "chalk";
import ora from "ora";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import semver from "semver";
import { runCommand } from "./exec.js";
import { loadConfig, parseTestCommand } from "./config.js";
import { assessRisk, RUST_UNSUPPORTED_MESSAGE } from "./explain.js";
import { detectEcosystem } from "./ecosystem.js";
import { runPythonUpgrade } from "./upgrade-python.js";
import { runRubyUpgrade } from "./upgrade-ruby.js";
import { runGoUpgrade } from "./upgrade-go.js";
import { emitAuditEvent } from "./audit-log.js";
import { reportVerification } from "./verification.js";
import { fetchWithTimeout } from "./http.js";
import {
  createManifestBackup,
  ensureUpshiftGitignore,
  latestBackupDir,
  restoreAfterReinstall,
  restoreBackupFiles,
} from "./backup.js";
import { sendTelemetry } from "./telemetry.js";
import { installInterruptRollback, type InterruptGuard } from "./interrupt-guard.js";
import { isDowngrade } from "./version-bump-kind.js";
import { findPeerConflicts, formatPeerConflictHelp, toPeerConflictError, type PeerConflict } from "./peer-deps.js";
import {
  resolvePackageManager,
  installPackage,
  getLockfileNames,
  getTestScript,
  runTests as runPmTests,
  reinstallDependencies,
  getAddCommand,
  getDeclaredDependency,
} from "./package-manager.js";

export type UpgradeOptions = {
  cwd: string;
  packageName: string;
  toVersion?: string;
  dryRun: boolean;
  yes?: boolean;
  skipTests?: boolean;
  ignoreScripts?: boolean;
};

export async function runUpgrade(options: UpgradeOptions): Promise<void> {
  const ecosystem = detectEcosystem(options.cwd);
  if (ecosystem === "rust") {
    throw new Error(RUST_UNSUPPORTED_MESSAGE);
  }
  if (ecosystem === "python") {
    await runPythonUpgrade({
      cwd: options.cwd,
      packageName: options.packageName,
      toVersion: options.toVersion,
      dryRun: options.dryRun,
      yes: options.yes,
      skipTests: options.skipTests,
    });
    return;
  }
  if (ecosystem === "ruby") {
    await runRubyUpgrade({
      cwd: options.cwd,
      packageName: options.packageName,
      toVersion: options.toVersion,
      dryRun: options.dryRun,
      yes: options.yes,
      skipTests: options.skipTests,
    });
    return;
  }
  if (ecosystem === "go") {
    await runGoUpgrade({
      cwd: options.cwd,
      packageName: options.packageName,
      toVersion: options.toVersion,
      dryRun: options.dryRun,
      yes: options.yes,
      skipTests: options.skipTests,
    });
    return;
  }

  const spinner = ora(`Upgrading ${options.packageName}...`).start();
  let packageManager: import("./package-manager.js").PackageManager = "npm";
  let currentVersion: string | null = null;
  let targetVersion: string | null = null;
  // Only ever roll back to the backup taken by *this* run. If we fail before taking one,
  // nothing has been modified and restoring an older backup would clobber the user's files.
  let backupDir: string | null = null;
  let guard: InterruptGuard | null = null;
  try {
    // In a workspace package the lockfile (and therefore the package manager) lives at the root.
    const resolved = resolvePackageManager(options.cwd);
    packageManager = resolved.pm;
    const lockRoot = { dir: resolved.lockRoot };

    const target = options.toVersion ?? "latest";
    const config = loadConfig(options.cwd);
    const customTestCommand = parseTestCommand(config.testCommand);
    const approval = config.approval ?? { mode: "prompt" as const, requireFor: ["major"] };
    const requireApprovalForMajor = (approval.requireFor ?? ["major"]).includes("major");
    const approvalMode = approval.mode ?? "prompt";

    currentVersion = getCurrentVersion(options.cwd, options.packageName);
    targetVersion = target === "latest" ? await getLatestVersion(options.packageName, options.cwd) : target;
    const installVersion =
      target === "latest" ? resolveLatestInstallVersion(options.cwd, options.packageName, targetVersion) : target;
    const isMajor = currentVersion && targetVersion && isMajorBump(currentVersion, targetVersion);

    // Without --to the target is `latest`, which can skip whole majors (eslint 8 → 10 skips 9).
    // Keep the target, but say so and give the exact command for the next major.
    const skipped =
      !options.toVersion && currentVersion && targetVersion ? skippedMajors(currentVersion, targetVersion) : [];
    if (skipped.length > 0) {
      const nextMajor = await getNewestInMajor(options.packageName, skipped[0], options.cwd);
      spinner.stop();
      process.stdout.write(
        chalk.yellow(
          formatSkippedMajorsWarning(options.packageName, currentVersion!, targetVersion!, skipped, nextMajor).join(
            "\n"
          ) + "\n"
        )
      );
      spinner.start(`Upgrading ${options.packageName}...`);
    }

    // Upgrade policy: block upgrades above configured risk level
    const blockRisk = config.upgradePolicy?.blockRisk;
    if (!options.dryRun && blockRisk && blockRisk.length > 0 && targetVersion) {
      const risk = await assessRisk(options.cwd, options.packageName, currentVersion ?? undefined, targetVersion);
      if (risk.level !== "low" && blockRisk.includes(risk.level as "high" | "medium")) {
        spinner.fail(
          `Upgrade blocked by policy (risk: ${risk.level}). Set upgradePolicy.blockRisk in .upshiftrc.json or use -y to override.`
        );
        risk.reasons.forEach((r) => {
          process.stdout.write(chalk.gray(`  - ${r}\n`));
        });
        process.exit(1);
      }
    }

    if (!options.dryRun && !options.yes && !config.autoConfirm && requireApprovalForMajor && isMajor) {
      if (approvalMode === "webhook" && approval.webhookUrl) {
        spinner.text = "Waiting for webhook approval...";
        const approved = await callApprovalWebhook(approval.webhookUrl, {
          packageName: options.packageName,
          currentVersion: currentVersion ?? undefined,
          targetVersion: targetVersion ?? undefined,
          cwd: options.cwd,
        });
        if (!approved) {
          spinner.fail("Upgrade rejected by webhook.");
          process.exit(1);
        }
        spinner.start(`Upgrading ${options.packageName}...`);
      } else if (approvalMode === "prompt") {
        if (process.stdin.isTTY) {
          spinner.stop();
          const approved = await promptApproval(
            options.packageName,
            currentVersion ?? "?",
            targetVersion ?? "?",
            skipped
          );
          if (!approved) {
            process.stdout.write(chalk.gray("Upgrade skipped.\n"));
            return;
          }
          spinner.start(`Upgrading ${options.packageName}...`);
        } else {
          spinner.fail(
            "Major upgrade requires approval (non-interactive). Use -y to apply anyway, or set approval.mode: none in .upshiftrc.json"
          );
          process.exit(1);
        }
      }
    }

    const backupFiles = getBackupFileList(options.cwd, packageManager, lockRoot.dir);
    const peerConflicts = targetVersion
      ? await preflightPeerConflicts(options.cwd, lockRoot.dir, options.packageName, targetVersion)
      : [];

    if (options.dryRun) {
      // A dry run must not write anything, including backups.
      spinner.succeed("Dry run complete");
      const addCmd = getAddCommand(packageManager, options.packageName, installVersion, {
        ignoreScripts: options.ignoreScripts,
        cwd: options.cwd,
      });
      process.stdout.write(
        [
          `Package manager: ${packageManager}`,
          `Command: ${addCmd}`,
          `Backup dir: ${path.join(options.cwd, ".upshift", "backups")}/<timestamp> (created when applied)`,
          `Backup files: ${backupFiles.map((f) => path.relative(options.cwd, f) || f).join(", ")}`,
          `Peer conflicts: ${peerConflicts.length === 0 ? "none detected" : peerConflicts.length}`,
          "Tests: " +
            (options.skipTests
              ? "skipped (--skip-tests)"
              : customTestCommand
                ? customTestCommand.join(" ")
                : getTestScript(options.cwd)
                  ? `${packageManager} test`
                  : "not configured"),
        ].join("\n") + "\n"
      );
      if (peerConflicts.length > 0) {
        process.stdout.write(
          chalk.yellow(
            formatPeerConflictHelp(peerConflicts, {
              packageManager,
              packageName: options.packageName,
              targetVersion,
            }).join("\n") + "\n"
          )
        );
      }
      if (isMajor) {
        process.stdout.write(
          chalk.gray(
            "Tip: Major upgrade. Run `upshift explain " +
              options.packageName +
              " --risk` or `--ai` first, and `upshift migrate " +
              options.packageName +
              " --list` for a migration template. Guides: " +
              MIGRATION_GUIDES_URL +
              "\n"
          )
        );
      }
      return;
    }

    if (peerConflicts.length > 0) {
      spinner.stop();
      process.stdout.write(
        chalk.yellow(`Warning: ${options.packageName}@${targetVersion} may conflict with installed peers:\n`) +
          chalk.yellow(
            formatPeerConflictHelp(peerConflicts, {
              packageManager,
              packageName: options.packageName,
              targetVersion,
            }).join("\n") + "\n"
          )
      );
      spinner.start(`Upgrading ${options.packageName}...`);
    }

    backupDir = createManifestBackup(options.cwd, backupFiles, {
      package: options.packageName,
      from: currentVersion ?? undefined,
      to: targetVersion ?? undefined,
    }).dir;
    guard = installInterruptRollback({
      cwd: options.cwd,
      backupDir,
      reinstallHint: `${packageManager} install`,
    });

    try {
      await installPackage(
        options.cwd,
        options.packageName,
        installVersion,
        packageManager,
        options.ignoreScripts ? { ignoreScripts: true } : undefined
      );
    } catch (installError) {
      const peerError = toPeerConflictError(installError, {
        packageManager,
        packageName: options.packageName,
        targetVersion,
      });
      throw peerError ?? installError;
    }

    if (isMajor) {
      process.stdout.write(
        chalk.gray(
          "Major bump: the dependency is updated; codemods are not applied automatically. Run `" +
            `upshift migrate ${options.packageName} --list` +
            "` for templates (when available), or `" +
            `upshift explain ${options.packageName} --ai` +
            "` for breaking-change guidance.\n"
        )
      );
    }

    const testScript = getTestScript(options.cwd);
    // null = no test run verified this upgrade; only a real, green run may set true.
    let testsPassed: boolean | null = null;
    let unverifiedReason = "no test script configured";
    if (options.skipTests) unverifiedReason = "tests skipped with --skip-tests";
    if (options.skipTests) {
      process.stdout.write(
        chalk.yellow("Skipping tests (--skip-tests); no automatic rollback if this upgrade breaks something.\n")
      );
    } else if (customTestCommand || testScript) {
      process.stdout.write(chalk.gray("Running tests...\n"));
      try {
        await runPmTests(options.cwd, packageManager);
        testsPassed = true;
        process.stdout.write(chalk.green("Tests passed.\n"));
      } catch {
        spinner.stop();
        process.stdout.write(chalk.red(`Tests failed after upgrading ${options.packageName}.\n`));
        const rolledBack = await tryRollback(options.cwd, packageManager, backupDir, options.ignoreScripts);
        if (rolledBack) {
          process.stdout.write(
            chalk.green("Rolled back to the previous state (package.json and lockfile restored).\n")
          );
        }
        process.stdout.write("Verification: failed (tests failed with the upgrade applied)\n");
        await emitAuditEvent("upgrade", "package", options.packageName, {
          from_version: currentVersion,
          to_version: targetVersion,
          outcome: "tests_failed",
        });
        reportUpgradeSignal({
          cwd: options.cwd,
          packageName: options.packageName,
          fromVersion: currentVersion ?? undefined,
          toVersion: targetVersion ?? "",
          outcome: "failure",
          testsPassed: false,
        }).catch(() => {});
        process.stdout.write(
          chalk.gray(
            "Next: Run `upshift explain " +
              options.packageName +
              " --ai` for breaking changes, or `upshift fix " +
              options.packageName +
              "` for AI-suggested code fixes.\n"
          )
        );
        process.exit(1);
      }
    } else {
      process.stdout.write(
        chalk.yellow("No test script configured. Skipping tests; no rollback on breakage.\n") +
          chalk.gray(
            'Add a "test" script in package.json (or "testCommand" in .upshiftrc.json) so Upshift can roll back if an upgrade breaks.\n'
          )
      );
    }

    if (process.env.UPSHIFT_RECORD_OUTCOMES === "1") {
      recordOutcome(options.cwd, {
        packageName: options.packageName,
        fromVersion: currentVersion ?? undefined,
        toVersion: targetVersion ?? undefined,
        testsPassed,
      });
    }

    await emitAuditEvent("upgrade", "package", options.packageName, {
      from_version: currentVersion,
      to_version: targetVersion,
      outcome: testsPassed ? "success" : "unverified",
    });

    // Non-fatally report upgrade signal only when telemetry is explicitly opted in
    reportUpgradeSignal({
      cwd: options.cwd,
      packageName: options.packageName,
      fromVersion: currentVersion ?? undefined,
      toVersion: targetVersion ?? "",
      outcome: testsPassed ? "success" : "partial",
      testsPassed,
    }).catch(() => {});

    reportVerification(spinner, testsPassed === true, unverifiedReason);
  } catch (error) {
    spinner.fail("Upgrade failed");
    if (backupDir && (await tryRollback(options.cwd, packageManager, backupDir, options.ignoreScripts))) {
      process.stdout.write(chalk.green("Rolled back to the previous state (package.json and lockfile restored).\n"));
    }
    reportUpgradeSignal({
      cwd: options.cwd,
      packageName: options.packageName,
      fromVersion: currentVersion ?? undefined,
      toVersion: targetVersion ?? "",
      outcome: "failure",
      testsPassed: false,
    }).catch(() => {});
    throw error;
  } finally {
    guard?.dispose();
  }
}

/**
 * Files an install can modify: the package's package.json and lockfile, plus the workspace-root
 * lockfile when the package lives inside a monorepo. Absent files are tracked too so that a
 * lockfile created by the install is removed again on rollback. npm writes to npm-shrinkwrap.json
 * instead of package-lock.json when one exists (and never creates it), so it is tracked when present.
 */
export function getBackupFileList(
  cwd: string,
  pm: import("./package-manager.js").PackageManager,
  lockRootDir: string = cwd
): string[] {
  const lockfiles = getLockfileNames(pm);
  const files = [path.join(cwd, "package.json"), ...lockfiles.map((lf) => path.join(cwd, lf))];
  if (path.resolve(lockRootDir) !== path.resolve(cwd)) files.push(...lockfiles.map((lf) => path.join(lockRootDir, lf)));
  if (pm === "npm") {
    const shrinkwraps = [...new Set([cwd, lockRootDir])].map((dir) => path.join(dir, "npm-shrinkwrap.json"));
    files.push(...shrinkwraps.filter((f) => existsSync(f)));
  }
  return files;
}

async function preflightPeerConflicts(
  cwd: string,
  lockRootDir: string,
  packageName: string,
  targetVersion: string
): Promise<PeerConflict[]> {
  try {
    const dirs = path.resolve(lockRootDir) === path.resolve(cwd) ? [cwd] : [cwd, lockRootDir];
    const targetPeers = await getTargetPeerDependencies(packageName, targetVersion, cwd);
    return findPeerConflicts(dirs, packageName, targetVersion, targetPeers);
  } catch {
    // Advisory only: never block an upgrade because the pre-flight check failed.
    return [];
  }
}

async function getTargetPeerDependencies(
  packageName: string,
  version: string,
  cwd: string
): Promise<Record<string, string>> {
  if (!semver.valid(version)) return {};
  try {
    const result = await runCommand(
      "npm",
      ["view", `${packageName}@${version}`, "peerDependencies", "--json"],
      cwd,
      [0]
    );
    const out = result.stdout.trim();
    if (!out) return {};
    const parsed = JSON.parse(out) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * Restore package.json + lockfile(s) from `backupDir` (defaults to the newest backup) and reinstall.
 * Pass the backup created by the current run whenever possible.
 *
 * Returns true only when every tracked file is byte-identical to the backup (or absent again) after the
 * reinstall, and the reinstall succeeded. Otherwise it prints what is left to do and returns false.
 */
export async function tryRollback(
  cwd: string,
  pm: import("./package-manager.js").PackageManager,
  backupDir?: string | null,
  ignoreScripts?: boolean
): Promise<boolean> {
  const dir = backupDir ?? latestBackupDir(cwd);
  if (!dir || !existsSync(dir)) return false;

  process.stdout.write(chalk.gray("Rolling back to the previous state...\n"));
  const result = restoreBackupFiles(cwd, dir);
  for (const s of result.skipped) {
    process.stdout.write(chalk.red(`Could not restore ${s.path}: ${s.reason}\n`));
  }

  let reinstalled = true;
  try {
    await reinstallDependencies(cwd, pm, ignoreScripts ? { ignoreScripts: true } : undefined);
  } catch {
    reinstalled = false;
    process.stdout.write(chalk.red(`Rollback ${pm} install failed. Please reinstall manually.\n`));
  }
  const drift = restoreAfterReinstall(cwd, dir);
  if (drift.length > 0) {
    process.stdout.write(
      chalk.red(`Rollback incomplete: ${drift.join(", ")} still differ from the backup at ${dir}\n`)
    );
  }
  return reinstalled && result.skipped.length === 0 && drift.length === 0;
}

function getCurrentVersion(cwd: string, packageName: string): string | null {
  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const raw = readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const spec = deps[packageName];
    if (!spec) return null;
    const coerced = semver.coerce(spec);
    return coerced?.version ?? null;
  } catch {
    return null;
  }
}

/**
 * The version to hand the installer when the target is `latest`. A bare `npm install <pkg>` stays inside
 * the range package.json already declares, so the resolved version must be explicit (or the `latest` tag
 * when the lookup failed) for the install to match the announced plan.
 *
 * Returns undefined (bare install) when pinning would do harm: the declared version is newer than
 * `latest` (a prerelease), or the spec is a workspace, alias, git or file reference that an explicit
 * version would replace with a registry package.
 */
function resolveLatestInstallVersion(cwd: string, packageName: string, latest: string | null): string | undefined {
  const declared = getDeclaredDependency(cwd, packageName)?.range;
  if (declared && (/[:/]/.test(declared) || (latest && isDowngrade(declared, latest)))) return undefined;
  return latest ?? "latest";
}

async function getLatestVersion(packageName: string, cwd: string): Promise<string | null> {
  try {
    const result = await runCommand("npm", ["view", packageName, "version"], cwd, [0]);
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

function isMajorBump(current: string, target: string): boolean {
  const c = semver.coerce(current)?.version;
  const t = semver.coerce(target)?.version;
  if (!c || !t) return true;
  return semver.major(t) > semver.major(c);
}

/** Framework migration guides (docs/ isn't shipped in the npm package, so link the repo). */
export const MIGRATION_GUIDES_URL = "https://github.com/repairman29/upshift-cli/tree/main/docs/migrations";

/** Majors strictly between `current` and `target`, e.g. 8.57.1 → 10.17.0 gives [9]. */
export function skippedMajors(current: string, target: string): number[] {
  const c = semver.coerce(current);
  const t = semver.coerce(target);
  if (!c || !t) return [];
  const out: number[] = [];
  for (let m = c.major + 1; m < t.major; m++) out.push(m);
  return out;
}

/** Newest non-prerelease version of `packageName` in `major`, from the npm registry; null if unknown. */
export async function getNewestInMajor(packageName: string, major: number, cwd: string): Promise<string | null> {
  try {
    const result = await runCommand("npm", ["view", packageName, "versions", "--json"], cwd, [0]);
    const parsed: unknown = JSON.parse(result.stdout || "[]");
    const versions = (Array.isArray(parsed) ? parsed : [parsed]).filter((v): v is string => typeof v === "string");
    return semver.maxSatisfying(versions, `^${major}.0.0`) ?? null;
  } catch {
    return null;
  }
}

export function formatSkippedMajorsWarning(
  packageName: string,
  current: string,
  target: string,
  skipped: number[],
  nextMajorVersion: string | null
): string[] {
  const majors = skipped.map((m) => `${m}.x`).join(", ");
  const lines = [
    `Warning: no --to given, so ${packageName} goes to latest (${target}) and skips ${majors} (current: ${current}).`,
  ];
  lines.push(
    nextMajorVersion
      ? `  To upgrade one major at a time: upshift upgrade ${packageName} --to ${nextMajorVersion}`
      : `  To upgrade one major at a time, pass --to with an exact ${skipped[0]}.x version.`
  );
  lines.push(`  Check for a migration template first: upshift migrate ${packageName} --list`);
  return lines;
}

async function promptApproval(
  packageName: string,
  current: string,
  target: string,
  skipped: number[] = []
): Promise<boolean> {
  const readline = await import("readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const skipNote = skipped.length ? `, skipping ${skipped.map((m) => `${m}.x`).join(", ")}` : "";
  return new Promise((resolve) => {
    rl.question(
      chalk.yellow(`Upgrade ${packageName} from ${current} to ${target} (major${skipNote})? [y/N] `),
      (answer) => {
        rl.close();
        resolve(/^y/i.test(answer?.trim() ?? ""));
      }
    );
  });
}

/** An approval webhook may wait for a human: allow longer than a registry call, but never forever. */
export const APPROVAL_WEBHOOK_TIMEOUT_MS = 60_000;

async function callApprovalWebhook(
  url: string,
  payload: { packageName: string; currentVersion?: string; targetVersion?: string; cwd: string }
): Promise<boolean> {
  try {
    // Bounded: a webhook that never answers is "not approved" (fail closed), never a hung upgrade.
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: "upgrade_proposed",
          ...payload,
          timestamp: new Date().toISOString(),
        }),
      },
      APPROVAL_WEBHOOK_TIMEOUT_MS
    );
    return res.ok;
  } catch {
    return false;
  }
}

function recordOutcome(
  cwd: string,
  outcome: {
    packageName: string;
    fromVersion?: string;
    toVersion?: string;
    testsPassed: boolean | null;
  }
): void {
  try {
    ensureUpshiftGitignore(cwd);
    const dir = path.join(cwd, ".upshift");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "outcomes.json");
    const existing: unknown[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    existing.push({
      ...outcome,
      recordedAt: new Date().toISOString(),
    });
    writeFileSync(file, JSON.stringify(existing, null, 2), "utf8");
  } catch {
    // best-effort
  }
}

/** Non-fatally post an upgrade outcome when telemetry + UPSHIFT_API_URL are explicitly opted in. */
export async function reportUpgradeSignal(opts: {
  cwd?: string;
  packageName: string;
  fromVersion: string | undefined;
  toVersion: string;
  outcome: "success" | "failure" | "partial";
  testsPassed: boolean | null;
}): Promise<void> {
  const apiBase = process.env.UPSHIFT_API_URL?.trim();
  if (!apiBase) return;
  await sendTelemetry(
    apiBase,
    {
      package: opts.packageName,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      outcome: opts.outcome,
      testsPassed: opts.testsPassed,
    },
    { cwd: opts.cwd ?? process.cwd(), env: process.env, packageName: opts.packageName }
  );
}
