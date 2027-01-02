import chalk from "chalk";
import ora from "ora";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import path from "path";
import semver from "semver";
import {
  resolvePackageManager,
  getOutdatedPackages,
  getTestScript,
  installPackage,
  installPackagesTogether,
  runTests,
  reinstallDependencies,
  type PackageManager,
  type OutdatedPackage,
} from "./package-manager.js";
import { loadConfig, parseTestCommand } from "./config.js";
import { assessRisk, RUST_UNSUPPORTED_MESSAGE, type AuditMemo } from "./explain.js";
import { getBackupFileList, tryRollback } from "./upgrade.js";
import { backupDrift, createManifestBackup } from "./backup.js";
import { formatExcluded, partitionExcluded, resolveExcludePatterns, type ExcludedPackage } from "./exclude.js";
import { detectEcosystem } from "./ecosystem.js";
import { getPythonOutdated, getRubyOutdated, getGoOutdated } from "./ecosystem.js";
import { runCommand } from "./exec.js";
import { describePeerConflict, toPeerConflictError } from "./peer-deps.js";
import { groupCoupledUpgrades, type CandidatePeers } from "./coupled-upgrades.js";
import { createPeerReader } from "./npm-peers.js";
import { readDeclaredRanges } from "./locked-versions.js";
import { berryRegistry, isYarnBerry, registrySpec } from "./yarn-berry.js";
import {
  findLockfilePeerConflicts,
  findSplitWorkspacePeers,
  formatPeerConflict,
  type NpmLockfile,
} from "./rollback-peers.js";
import { readPnpmPeerConflicts } from "./pnpm-lock-peers.js";
import { findWorkspaceRoot } from "./monorepo.js";
import { runPythonUpgrade, createBackupPython, tryRollbackPython, getTestCommandPython } from "./upgrade-python.js";
import { runRubyUpgrade, createBackupRuby, tryRollbackRuby, getTestCommandRuby } from "./upgrade-ruby.js";
import { runGoUpgrade, createBackupGo, tryRollbackGo, getTestCommandGo } from "./upgrade-go.js";

export type BatchUpgradeOptions = {
  cwd: string;
  mode: "all" | "minor" | "patch";
  dryRun?: boolean;
  yes?: boolean;
  skipTests?: boolean;
  ignoreScripts?: boolean;
  /**
   * Node only (npm/yarn/pnpm/bun): install + test each package on its own; a failure rolls back only that
   * package. Packages that only work together (react + react-dom) are one unit.
   */
  isolate?: boolean;
  /** Write a machine-readable JSON report of the run to this path. */
  reportPath?: string;
  /** Package names / globs to skip (from --exclude); the config file's `exclude`/`ignore` are added. */
  exclude?: string[];
};

export type BatchMode = BatchUpgradeOptions["mode"];
export type UpgradeType = "major" | "minor" | "patch";

export type BatchReportEntry = {
  name: string;
  from: string;
  to: string;
  type: UpgradeType;
  /** --isolate only: every package of the unit this one was upgraded (or reverted) with, itself included. Absent when it was alone. */
  group?: string[];
};

export type BatchFailure = BatchReportEntry & {
  /**
   * install: the package manager refused the upgrade (non-peer reason).
   * peer: the upgrade breaks a peer-dependency range (refused with ERESOLVE, or accepted with a
   *       lockfile whose locked versions violate a peer range); it was reverted.
   * test: the test command failed with the upgrade applied; it was reverted.
   * skipped: --isolate stopped before trying it because restoring an earlier failure failed.
   */
  stage: "install" | "peer" | "test" | "skipped";
  reason: string;
};

export type BatchReport = {
  schemaVersion: 1;
  ecosystem: string;
  mode: BatchMode;
  dryRun: boolean;
  isolate: boolean;
  planned: BatchReportEntry[];
  upgraded: BatchReportEntry[];
  failed: BatchFailure[];
  /** Outcome of the post-upgrade test run(s). "none" = no test command found. */
  tests: "passed" | "failed" | "skipped" | "none" | "not-run";
  /**
   * Whether a real test run checked the upgrades. "unverified" = packages were upgraded without one
   * (`tests` is "none" or "skipped"); null = nothing was upgraded or tested. Set when the run finishes.
   */
  verification?: "passed" | "failed" | "unverified" | null;
  /** True when a failed test run caused every upgrade in the batch to be reverted. */
  rolledBack: boolean;
  /** Outdated packages skipped by --exclude or the config's `exclude`/`ignore` (always set by this version; absent in older reports). */
  excluded?: ExcludedPackage[];
};

export type UpgradeCandidate = {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  upgradeType: "major" | "minor" | "patch";
  target: string;
  group?: string[];
};

export async function runBatchUpgrade(options: BatchUpgradeOptions): Promise<BatchReport> {
  const ecosystem = detectEcosystem(options.cwd);
  if (ecosystem === "rust") {
    throw new Error(RUST_UNSUPPORTED_MESSAGE);
  }
  if (options.isolate && (ecosystem === "python" || ecosystem === "ruby" || ecosystem === "go")) {
    process.stdout.write(
      chalk.yellow(`--isolate is only supported for npm, yarn and pnpm; ignoring it for ${ecosystem}.\n`)
    );
  }
  if (ecosystem === "python") {
    return finish(options, await runBatchUpgradeEcosystem(options, "python"));
  }
  if (ecosystem === "ruby") {
    return finish(options, await runBatchUpgradeEcosystem(options, "ruby"));
  }
  if (ecosystem === "go") {
    return finish(options, await runBatchUpgradeEcosystem(options, "go"));
  }
  return finish(options, await runBatchUpgradeNode(options));
}

async function runBatchUpgradeNode(options: BatchUpgradeOptions): Promise<BatchReport> {
  const spinner = ora("Scanning for upgradeable dependencies...").start();

  try {
    // In a workspace package the lockfile (and so the package manager) lives at the workspace root.
    const { pm: packageManager, lockRoot } = resolvePackageManager(options.cwd);
    const report = newReport(packageManager, options);
    spinner.text = `Using ${packageManager}...`;

    const outdatedAll = await getOutdatedPackages(options.cwd, packageManager, { ownOnly: true });
    if (path.resolve(options.cwd) === path.resolve(lockRoot) && findWorkspaceRoot(options.cwd)?.workspaces.length) {
      spinner.stop();
      process.stdout.write(
        chalk.gray(
          "Workspace root: only its own dependencies are checked. Use --cwd <workspace> to upgrade a workspace package.\n"
        )
      );
      spinner.start();
    }
    if (outdatedAll.length === 0) {
      spinner.succeed("All dependencies are up to date!");
      return report;
    }
    const outdatedRaw = applyExcludes(options, outdatedAll, report, spinner);
    if (outdatedRaw.length === 0) return report;

    let candidates = selectCandidates(outdatedRaw, options.mode);

    // Upgrade policy: remove candidates blocked by risk level
    const config = loadConfig(options.cwd);
    const blockRisk = config.upgradePolicy?.blockRisk;
    if (blockRisk && blockRisk.length > 0) {
      const before = candidates.length;
      const allowed: UpgradeCandidate[] = [];
      const auditCache: AuditMemo = new Map();
      for (const pkg of candidates) {
        const risk = await assessRisk(options.cwd, pkg.name, pkg.current, pkg.target, { auditCache });
        if (risk.level === "low" || !blockRisk.includes(risk.level as "high" | "medium")) allowed.push(pkg);
      }
      candidates = allowed;
      if (before > candidates.length) {
        process.stdout.write(
          chalk.gray(
            `Skipped ${before - candidates.length} upgrade(s) due to upgrade policy (blockRisk: ${blockRisk.join(", ")}).\n`
          )
        );
      }
    }

    if (candidates.length === 0) {
      reportNoCandidates(spinner, outdatedRaw.length, options.mode, true);
      return report;
    }

    const units = options.isolate
      ? groupCoupledUpgrades(candidates, await readCandidatePeers(options.cwd, packageManager, candidates))
      : [];
    for (const unit of units) if (unit.length > 1) for (const pkg of unit) pkg.group = unit.map((p) => p.name);

    spinner.succeed(`Found ${candidates.length} ${options.mode} upgrades (${packageManager})`);
    printCandidates(candidates);
    for (const unit of units) {
      if (unit.length > 1) process.stdout.write(chalk.gray(`\n  Upgraded as one unit: ${unitName(unit)}\n`));
    }
    report.planned = candidates.map(toEntry);

    if (options.dryRun) {
      process.stdout.write(chalk.gray("\nDry run - no changes applied.\n"));
      process.stdout.write(chalk.gray("Remove --dry-run to apply these upgrades.\n"));
      return report;
    }

    if (!(await confirmOrRefuse(options, candidates.length))) return report;

    const backupDir = createBackup(options.cwd, packageManager, lockRoot);
    process.stdout.write(chalk.gray(`\nBackup created: ${backupDir}\n\n`));

    const customTestCommand = parseTestCommand(config.testCommand);
    const hasTests = !options.skipTests && Boolean(customTestCommand || getTestScript(options.cwd));

    if (options.isolate) {
      await upgradeIsolated(options, packageManager, lockRoot, units, hasTests, report);
    } else {
      for (const pkg of candidates) {
        const pkgSpinner = ora(`Upgrading ${pkg.name}...`).start();
        try {
          await installPackage(
            options.cwd,
            pkg.name,
            pkg.target,
            packageManager,
            options.ignoreScripts ? { ignoreScripts: true } : undefined
          );
          pkgSpinner.succeed(`${pkg.name} ${pkg.current} → ${pkg.target}`);
          report.upgraded.push(toEntry(pkg));
        } catch (error) {
          const reason = failureReason(error);
          pkgSpinner.fail(`${pkg.name} failed to upgrade: ${reason}`);
          report.failed.push({ ...toEntry(pkg), stage: "install", reason });
        }
      }

      if (options.skipTests) {
        report.tests = "skipped";
      } else if (!hasTests) {
        report.tests = "none";
      } else if (report.upgraded.length > 0) {
        const testSpinner = ora("Running tests...").start();
        try {
          await runTests(options.cwd, packageManager);
          testSpinner.succeed("Tests passed");
          report.tests = "passed";
        } catch {
          testSpinner.stop();
          report.tests = "failed";
          process.stdout.write(chalk.red("Tests failed after the batch upgrade.\n"));
          report.rolledBack = await tryRollback(options.cwd, packageManager, backupDir, options.ignoreScripts);
          if (report.rolledBack) {
            process.stdout.write(
              chalk.green("Rolled back to the previous state (package.json and lockfile restored).\n")
            );
          }
          // Even if the reinstall failed, restored manifests mean no upgrade is applied any more.
          if (backupDrift(options.cwd, backupDir).length === 0) report.upgraded = [];
          process.stdout.write(
            chalk.gray(
              "Next: Re-run with `--isolate` to test each package on its own and keep the ones that pass, or run `upshift explain <package> --ai` for breaking-change guidance.\n"
            )
          );
          return report;
        }
      }
    }

    printSummary(report);
    return report;
  } catch (error) {
    spinner.fail("Batch upgrade failed");
    throw error;
  }
}

const unitName = (unit: UpgradeCandidate[]): string => unit.map((p) => p.name).join(" + ");

/** Peer ranges of every candidate in its current and target version, from the registry. */
async function readCandidatePeers(
  cwd: string,
  pm: PackageManager,
  candidates: UpgradeCandidate[]
): Promise<Map<string, CandidatePeers>> {
  const out = new Map<string, CandidatePeers>();
  if (candidates.length < 2) return out;
  const readPeers = createPeerReader(cwd, pm === "yarn" && isYarnBerry(cwd) ? { registry: berryRegistry(cwd) } : {});
  const ranges = readDeclaredRanges(cwd);
  const queue = [...candidates];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      // An alias (npm:other@^1) has the other package's peers; a git or file dependency has none here.
      const pkg = registrySpec(c.name, ranges.get(c.name) ?? "*")?.pkg ?? c.name;
      const [current, target] = await readPeers(pkg, [c.current, c.target]);
      out.set(c.name, { current, target });
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, worker));
  return out;
}

/**
 * Upgrade one unit at a time: install, check peer ranges, run tests, and on failure restore
 * package.json and the lockfile(s) to the exact bytes before THAT unit (deleting any lockfile
 * the install created) and reinstall, so one breaking upgrade never blocks or poisons the rest.
 * A unit is a single package, or packages that only work together (see coupled-upgrades.ts): those
 * are installed by one command and tested once, and they land or are reverted together.
 *
 * Peer-range conflicts (e.g. bumping `@stripe/stripe-js` past the range `@stripe/react-stripe-js`
 * peer-depends on) are caught twice: an install the package manager refuses (npm ERESOLVE, pnpm
 * ERR_PNPM_PEER_DEP_ISSUES) is recorded as stage "peer", and an install that *succeeds* but leaves an
 * npm or pnpm lockfile with a new peer violation is reverted before tests ever run. That is pnpm's default,
 * and npm's with legacy-peer-deps / --force or inside a workspace (see findSplitWorkspacePeers).
 *
 * If a restore itself fails the tree is in an unknown state, so the remaining packages are
 * reported as "skipped" instead of being tested on top of it.
 */
async function upgradeIsolated(
  options: BatchUpgradeOptions,
  packageManager: PackageManager,
  lockRoot: string,
  units: UpgradeCandidate[][],
  hasTests: boolean,
  report: BatchReport
): Promise<void> {
  const files = getBackupFileList(options.cwd, packageManager, lockRoot);
  const installOptions = options.ignoreScripts ? { ignoreScripts: true } : undefined;
  let testsRan = false;

  for (let idx = 0; idx < units.length; idx++) {
    const unit = units[idx];
    const name = unitName(unit);
    const change = unit.map((p) => `${p.name} ${p.current} → ${p.target}`).join(", ");
    const snapshot = snapshotFiles(files);
    const peersBefore = new Set(lockfilePeerConflicts(files).map(formatPeerConflict));
    const fail = (stage: BatchFailure["stage"], reason: string) => {
      for (const pkg of unit) report.failed.push({ ...toEntry(pkg), stage, reason });
    };
    const revert = async (): Promise<boolean> => {
      const ok = await restoreSnapshot(options.cwd, packageManager, files, snapshot, options.ignoreScripts);
      if (!ok) {
        process.stdout.write(
          chalk.red(`  Restoring the tree after ${name} failed; run \`upshift rollback\` to recover.\n`)
        );
        for (const rest of units.slice(idx + 1).flat()) {
          report.failed.push({
            ...toEntry(rest),
            stage: "skipped",
            reason: `not attempted: restoring the tree after ${name} failed`,
          });
        }
      }
      return ok;
    };

    const spinner = ora(`Upgrading ${name}...`).start();
    try {
      if (unit.length === 1) {
        await installPackage(options.cwd, unit[0].name, unit[0].target, packageManager, installOptions);
      } else {
        const packages = unit.map((p) => ({ name: p.name, version: p.target }));
        await installPackagesTogether(options.cwd, packages, packageManager, installOptions);
      }
    } catch (error) {
      const peer = toPeerConflictError(error, { packageManager, packageName: name, targetVersion: unit[0].target });
      const reason = peer?.conflicts[0] ? describePeerConflict(peer.conflicts[0]) : failureReason(error);
      spinner.fail(`${name} failed to ${peer ? "resolve peers" : "install"}: ${reason}`);
      fail(peer ? "peer" : "install", reason);
      if (!(await revert())) break;
      continue;
    }

    const newPeers = lockfilePeerConflicts(files).filter((c) => !peersBefore.has(formatPeerConflict(c)));
    if (newPeers.length > 0) {
      const reason = describePeerConflict(newPeers[0]) + (newPeers.length > 1 ? ` (+${newPeers.length - 1} more)` : "");
      spinner.fail(`${change}: peer range conflict, reverted`);
      fail("peer", reason);
      if (!(await revert())) break;
      continue;
    }

    if (hasTests) {
      spinner.text = `Testing ${change}...`;
      testsRan = true;
      try {
        await runTests(options.cwd, packageManager);
      } catch (error) {
        spinner.fail(`${change}: tests failed, reverted`);
        fail("test", failureReason(error));
        if (!(await revert())) break;
        continue;
      }
    }

    spinner.succeed(`${change}${hasTests ? " (tests passed)" : ""}`);
    for (const pkg of unit) report.upgraded.push(toEntry(pkg));
  }

  if (options.skipTests) report.tests = "skipped";
  else if (!hasTests) report.tests = "none";
  else if (!testsRan) report.tests = "not-run";
  else report.tests = report.failed.some((f) => f.stage === "test") ? "failed" : "passed";
}

/** Exact bytes of each file, or null for a file that does not exist (yet). */
function snapshotFiles(files: string[]): (Buffer | null)[] {
  return files.map((file) => (existsSync(file) ? readFileSync(file) : null));
}

/**
 * Put every file back to its snapshot (deleting files the install created) and reinstall.
 * The reinstall can itself create or rewrite a lockfile, so the snapshot is put back once more after it.
 * Returns false when the reinstall failed, i.e. node_modules may not match the restored lockfile.
 */
export async function restoreSnapshot(
  cwd: string,
  packageManager: PackageManager,
  files: string[],
  snapshot: (Buffer | null)[],
  ignoreScripts?: boolean
): Promise<boolean> {
  const putBack = () =>
    files.forEach((file, i) => {
      const bytes = snapshot[i];
      const current = existsSync(file) ? readFileSync(file) : null;
      if (bytes && !current?.equals(bytes)) writeFileSync(file, bytes);
      else if (!bytes && current) rmSync(file, { force: true });
    });
  putBack();
  try {
    await reinstallDependencies(cwd, packageManager, ignoreScripts ? { ignoreScripts: true } : undefined);
    return true;
  } catch {
    return false;
  } finally {
    putBack();
  }
}

/** Peer-range violations in the npm and pnpm lockfiles among `files` (none for yarn/bun or unreadable files). */
export function lockfilePeerConflicts(files: string[]) {
  return files
    .filter((f) => existsSync(f))
    .flatMap((f) => {
      try {
        if (path.basename(f) === "pnpm-lock.yaml") return readPnpmPeerConflicts(f);
        if (!["package-lock.json", "npm-shrinkwrap.json"].includes(path.basename(f))) return [];
        const lock = JSON.parse(readFileSync(f, "utf8")) as NpmLockfile;
        return [...findLockfilePeerConflicts(lock), ...findSplitWorkspacePeers(lock)];
      } catch {
        return [];
      }
    });
}

type EcosystemAdapter = {
  label: string;
  noun: string;
  outdated: (cwd: string) => Promise<OutdatedPackage[]>;
  upgrade: (cwd: string, name: string, version: string) => Promise<void>;
  backup: (cwd: string) => string;
  rollback: (cwd: string, backupDir: string) => Promise<void>;
  testCommand: (cwd: string) => string[] | null | Promise<string[] | null>;
};

const subOptions = (cwd: string, packageName: string, toVersion: string) => ({
  cwd,
  packageName,
  toVersion,
  dryRun: false,
  yes: true,
  skipTests: true,
});

const ADAPTERS: Record<"python" | "ruby" | "go", EcosystemAdapter> = {
  python: {
    label: "Python",
    noun: "Python packages",
    outdated: getPythonOutdated,
    upgrade: (cwd, name, v) => runPythonUpgrade(subOptions(cwd, name, v)),
    backup: createBackupPython,
    rollback: tryRollbackPython,
    testCommand: getTestCommandPython,
  },
  ruby: {
    label: "Ruby",
    noun: "Ruby gems",
    outdated: getRubyOutdated,
    upgrade: (cwd, name, v) => runRubyUpgrade(subOptions(cwd, name, v)),
    backup: createBackupRuby,
    rollback: tryRollbackRuby,
    testCommand: getTestCommandRuby,
  },
  go: {
    label: "Go",
    noun: "Go modules",
    outdated: getGoOutdated,
    upgrade: (cwd, name, v) => runGoUpgrade(subOptions(cwd, name, v)),
    backup: createBackupGo,
    rollback: tryRollbackGo,
    testCommand: getTestCommandGo,
  },
};

async function runBatchUpgradeEcosystem(
  options: BatchUpgradeOptions,
  ecosystem: keyof typeof ADAPTERS
): Promise<BatchReport> {
  const adapter = ADAPTERS[ecosystem];
  const report = newReport(ecosystem, options);
  const spinner = ora(`Scanning for outdated ${adapter.noun}...`).start();
  try {
    const outdatedAll = await adapter.outdated(options.cwd);
    if (outdatedAll.length === 0) {
      spinner.succeed(`All ${adapter.label} dependencies are up to date!`);
      return report;
    }
    const outdatedRaw = applyExcludes(options, outdatedAll, report, spinner);
    if (outdatedRaw.length === 0) return report;
    const candidates = selectCandidates(outdatedRaw, options.mode);
    if (candidates.length === 0) {
      reportNoCandidates(spinner, outdatedRaw.length, options.mode, false);
      return report;
    }
    spinner.succeed(`Found ${candidates.length} ${options.mode} upgrades (${adapter.label})`);
    printCandidates(candidates);
    report.planned = candidates.map(toEntry);
    if (options.dryRun) {
      process.stdout.write(chalk.gray("\nDry run - no changes applied.\n"));
      return report;
    }
    if (!(await confirmOrRefuse(options, candidates.length))) return report;

    const backupDir = adapter.backup(options.cwd);
    process.stdout.write(chalk.gray(`\nBackup created: ${backupDir}\n\n`));
    for (const pkg of candidates) {
      const pkgSpinner = ora(`Upgrading ${pkg.name}...`).start();
      try {
        await adapter.upgrade(options.cwd, pkg.name, pkg.target);
        pkgSpinner.succeed(`${pkg.name} ${pkg.current} → ${pkg.target}`);
        report.upgraded.push(toEntry(pkg));
      } catch (error) {
        const reason = failureReason(error);
        pkgSpinner.fail(`${pkg.name} failed to upgrade: ${reason}`);
        report.failed.push({ ...toEntry(pkg), stage: "install", reason });
      }
    }
    if (options.skipTests) {
      report.tests = "skipped";
    } else {
      const parts = await adapter.testCommand(options.cwd);
      if (!parts || parts.length === 0) {
        report.tests = "none";
      } else if (report.upgraded.length > 0) {
        const testSpinner = ora("Running tests...").start();
        try {
          await runCommand(parts[0], parts.slice(1), options.cwd);
          testSpinner.succeed("Tests passed");
          report.tests = "passed";
        } catch {
          testSpinner.fail("Tests failed - rolling back all upgrades");
          await adapter.rollback(options.cwd, backupDir);
          report.tests = "failed";
          report.rolledBack = true;
          report.upgraded = [];
          return report;
        }
      }
    }
    printSummary(report);
    return report;
  } catch (error) {
    spinner.fail("Batch upgrade failed");
    throw error;
  }
}

/** The upgrade kind of current → target, or null when target is not newer than current. */
export function classifyUpgrade(current: string, target: string): UpgradeType | null {
  const from = semver.coerce(current, { loose: true });
  const to = semver.coerce(target, { loose: true });
  if (!from || !to || !semver.gt(to, from)) return null;
  if (to.major > from.major) return "major";
  if (to.minor > from.minor) return "minor";
  return "patch";
}

const ALLOWED: Record<BatchMode, UpgradeType[]> = {
  all: ["major", "minor", "patch"],
  minor: ["minor", "patch"],
  patch: ["patch"],
};

/**
 * Turn raw outdated entries into upgrade candidates for a batch mode.
 *
 * - The target is the newest of `latest` and `wanted` that the mode allows, so an exact pin
 *   (`"x": "1.0.0"`, where wanted === current) still gets its in-major upgrade under
 *   --all-minor, and a package whose latest is a new major still gets its in-range
 *   minor/patch (`wanted`).
 * - A missing `current` (npm/pnpm omit it before `install`, e.g. a fresh CI checkout) falls
 *   back to `wanted`, the version an install would resolve today.
 * - Entries whose target is not newer than current are dropped instead of being "upgraded"
 *   to the same version.
 */
export function selectCandidates(outdated: OutdatedPackage[], mode: BatchMode): UpgradeCandidate[] {
  const out: UpgradeCandidate[] = [];
  for (const pkg of outdated) {
    const current = pkg.current || pkg.wanted;
    if (!current) continue;
    const options = [pkg.latest, pkg.wanted].filter((v): v is string => Boolean(v));
    for (const target of options) {
      const kind = classifyUpgrade(current, target);
      if (kind && ALLOWED[mode].includes(kind)) {
        out.push({ ...pkg, current, upgradeType: kind, target });
        break;
      }
    }
  }
  return out;
}

function newReport(ecosystem: string, options: BatchUpgradeOptions): BatchReport {
  return {
    schemaVersion: 1,
    ecosystem,
    mode: options.mode,
    dryRun: Boolean(options.dryRun),
    isolate: Boolean(options.isolate),
    planned: [],
    upgraded: [],
    failed: [],
    tests: "not-run",
    rolledBack: false,
    excluded: [],
  };
}

function toEntry(pkg: UpgradeCandidate): BatchReportEntry {
  const entry = { name: pkg.name, from: pkg.current, to: pkg.target, type: pkg.upgradeType };
  return pkg.group ? { ...entry, group: pkg.group } : entry;
}

/** One line explaining why a command failed: the last non-empty stderr line, else the message. */
export function failureReason(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === "string") {
    const lines = stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^npm (ERR!|error) *$/.test(l));
    const line = lines.find((l) => /\b(ERESOLVE|ETARGET|E404|ENOTFOUND|ERR_PNPM|error)\b/i.test(l)) ?? lines[0];
    if (line) return truncate(line);
  }
  // pnpm prints its errors on stdout.
  const stdout = (error as { stdout?: unknown } | null)?.stdout;
  const pnpmError = typeof stdout === "string" ? /^.*\bERR_PNPM_.*$/m.exec(stdout)?.[0].trim() : undefined;
  if (pnpmError) return truncate(pnpmError);
  return truncate(error instanceof Error ? error.message : String(error));
}

function truncate(s: string, max = 200): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** What the finished run may claim: only a test run that really happened counts as "passed". */
export function batchVerification(report: BatchReport): NonNullable<BatchReport["verification"]> | null {
  if (report.tests === "passed" || report.tests === "failed") return report.tests;
  return report.upgraded.length > 0 ? "unverified" : null;
}

function finish(options: BatchUpgradeOptions, report: BatchReport): BatchReport {
  report.verification = batchVerification(report);
  if (report.verification === "unverified") {
    const why = report.tests === "skipped" ? "tests skipped with --skip-tests" : "no test command found";
    process.stdout.write(chalk.yellow(`Verification: unverified (${why})\n`));
  }
  if (options.reportPath) {
    writeFileSync(options.reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    process.stdout.write(chalk.gray(`Report written to ${options.reportPath}\n`));
  }
  return report;
}

/** Exit status for a finished batch: 0 if everything planned landed (or nothing to do), 1 otherwise. */
export function batchExitCode(report: BatchReport): 0 | 1 {
  return report.failed.length > 0 || report.tests === "failed" ? 1 : 0;
}

function printCandidates(candidates: UpgradeCandidate[]): void {
  process.stdout.write(chalk.bold("\nPackages to upgrade:\n\n"));
  for (const pkg of candidates) {
    const typeColor =
      pkg.upgradeType === "major" ? chalk.red : pkg.upgradeType === "minor" ? chalk.yellow : chalk.green;
    process.stdout.write(
      `  ${chalk.cyan(pkg.name.padEnd(30))} ${pkg.current.padEnd(12)} → ${typeColor(pkg.target.padEnd(12))} ${chalk.gray(`(${pkg.upgradeType})`)}\n`
    );
  }
}

/**
 * Drop packages matching --exclude / the config's `exclude`/`ignore` BEFORE anything is planned,
 * backed up or installed, record them in the report and say so. Returns the packages left.
 */
function applyExcludes<T extends { name: string }>(
  options: BatchUpgradeOptions,
  outdated: T[],
  report: BatchReport,
  spinner: { succeed: (text: string) => unknown }
): T[] {
  const patterns = resolveExcludePatterns(options.cwd, "upgrade", options.exclude ?? []);
  const { kept, excluded } = partitionExcluded(outdated, patterns);
  report.excluded = excluded;
  if (excluded.length === 0) return kept;
  if (kept.length === 0) {
    spinner.succeed(`Nothing to upgrade: all ${outdated.length} outdated packages are excluded`);
  }
  process.stdout.write(chalk.gray(`${formatExcluded(excluded)}\n`));
  return kept;
}

function reportNoCandidates(
  spinner: { succeed: (text: string) => unknown },
  outdatedCount: number,
  mode: BatchMode,
  hintAll: boolean
): void {
  spinner.succeed(`No ${mode} updates available`);
  process.stdout.write(chalk.gray(`Found ${outdatedCount} outdated packages, but none match the ${mode} criteria.\n`));
  if (hintAll && mode !== "all") {
    process.stdout.write(chalk.gray("Run `upshift upgrade --all --dry-run` to see all available upgrades.\n"));
  }
}

function printSummary(report: BatchReport): void {
  process.stdout.write(chalk.bold("\nUpgrade Summary:\n"));
  process.stdout.write(chalk.green(`  ✔ ${report.upgraded.length} packages upgraded\n`));
  if (report.failed.length > 0) {
    process.stdout.write(chalk.red(`  ✖ ${report.failed.length} packages failed\n`));
    for (const f of report.failed) {
      process.stdout.write(chalk.gray(`    - ${f.name} ${f.from} → ${f.to} (${f.stage}): ${f.reason}\n`));
    }
  }
  process.stdout.write(chalk.gray("\nTip: Run `upshift rollback` to undo all changes.\n"));
}

/**
 * Ask before applying. Without a TTY there is nobody to answer, so refuse loudly instead of
 * printing a prompt and exiting 0 with nothing applied (which made scheduled runs look green).
 */
async function confirmOrRefuse(options: BatchUpgradeOptions, count: number): Promise<boolean> {
  if (options.yes) return true;
  if (!process.stdin.isTTY) {
    throw new Error(
      `Refusing to apply ${count} upgrade(s) without confirmation: stdin is not a terminal. Re-run with --yes (or --dry-run to preview).`
    );
  }
  const confirmed = await confirmUpgrade(count);
  if (!confirmed) process.stdout.write(chalk.gray("\nNo changes applied.\n"));
  return confirmed;
}

/**
 * Back up package.json and every lockfile the package manager may write (including the
 * workspace-root lockfile for a workspace package) so `upshift rollback` restores all of them.
 */
function createBackup(cwd: string, pm: PackageManager, lockRoot: string = cwd): string {
  return createManifestBackup(cwd, getBackupFileList(cwd, pm, lockRoot)).dir;
}

async function confirmUpgrade(count: number): Promise<boolean> {
  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(chalk.yellow(`\nUpgrade ${count} packages? [y/N] `), (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}
