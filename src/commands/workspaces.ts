import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import path from "path";
import {
  detectMonorepo,
  findWorkspaceRoot,
  getAllDependencies,
  formatMonorepoSummary,
  type MonorepoInfo,
} from "../lib/monorepo.js";
import { getOutdatedPackages, resolvePackageManager, type OutdatedPackage } from "../lib/package-manager.js";
import {
  computeHealthScore,
  gradeFor,
  summarizeVulnerabilityCounts,
  type HealthGrade,
  type HealthScore,
} from "../lib/health-score.js";
import { writeJson, writeJsonError } from "../lib/json-output.js";
import { auditUnknownReason } from "../lib/vulnerability-audit.js";

export function workspacesCommand(): Command {
  return new Command("workspaces")
    .alias("ws")
    .description("Scan monorepo workspaces for outdated dependencies")
    .option("--json", "Output results as JSON")
    .option("--score", "Compute aggregate health score for all workspaces")
    .option("--cwd <path>", "Project directory", process.cwd())
    .action(async (options) => {
      try {
        if (options.score) {
          await runWorkspacesScore(options.cwd, Boolean(options.json));
          return;
        }
        await runWorkspacesScan(options.cwd, Boolean(options.json));
      } catch (error) {
        if (options.json) {
          writeJsonError(error);
        } else {
          const message = error instanceof Error ? error.message : "Unknown error";
          console.error(`Error: ${message}`);
        }
        process.exit(1);
      }
    });
}

/** Resolve the monorepo for cwd, walking up when cwd is a workspace package inside a monorepo. */
export function resolveMonorepo(cwd: string): MonorepoInfo {
  const direct = detectMonorepo(cwd);
  if (direct.type !== "none") return direct;
  return findWorkspaceRoot(cwd) ?? direct;
}

export type WorkspacesReport = {
  monorepo: {
    type: MonorepoInfo["type"];
    root: string;
    workspaceCount: number;
    invalidWorkspaces: Array<{ path: string; reason: string }>;
  };
  workspaces: Array<{ name: string; path: string; dependencyCount: number }>;
  outdated: OutdatedPackage[];
  sharedDependencies: Array<{
    name: string;
    version: string;
    versions: string[];
    usedIn: string[];
    hasConflict: boolean;
  }>;
};

/** Build the `workspaces --json` document. The shape is identical for monorepos and single packages. */
export function buildWorkspacesReport(monorepo: MonorepoInfo, outdated: OutdatedPackage[]): WorkspacesReport {
  const allDeps = getAllDependencies(monorepo);
  return {
    monorepo: {
      type: monorepo.type,
      root: monorepo.root,
      workspaceCount: monorepo.workspaces.length,
      invalidWorkspaces: monorepo.invalidWorkspaces ?? [],
    },
    workspaces: monorepo.workspaces.map((ws) => ({
      name: ws.name,
      path: ws.path,
      dependencyCount: Object.keys({
        ...ws.packageJson.dependencies,
        ...ws.packageJson.devDependencies,
      }).length,
    })),
    outdated,
    sharedDependencies: Array.from(allDeps.entries())
      .filter(([, info]) => info.workspaces.length > 1)
      .map(([name, info]) => ({
        name,
        version: info.version,
        versions: info.versions,
        usedIn: info.workspaces,
        hasConflict: info.hasConflict,
      })),
  };
}

export async function runWorkspacesScan(cwd: string, json: boolean): Promise<void> {
  const spinner = ora({ text: "Detecting monorepo structure...", isSilent: json }).start();

  const monorepo = resolveMonorepo(cwd);

  if (monorepo.type === "none") {
    if (json) {
      writeJson(buildWorkspacesReport(monorepo, []));
      return;
    }
    spinner.info("Not a monorepo - use `upshift scan` for single packages");
    return;
  }

  spinner.succeed(`Found ${formatMonorepoSummary(monorepo)}`);

  // Get all dependencies across workspaces
  const allDeps = getAllDependencies(monorepo);

  // Scan for outdated dependencies across root AND every workspace package
  const outdatedSpinner = ora({ text: "Scanning workspaces for outdated dependencies...", isSilent: json }).start();

  const seenOutdated = new Map<string, OutdatedPackage>();
  const scanDirs = [
    monorepo.root,
    ...monorepo.workspaces
      .map((ws) => ws.path)
      .filter((wsPath) => path.resolve(wsPath) !== path.resolve(monorepo.root)),
  ];

  let pm: import("../lib/package-manager.js").PackageManager | undefined;
  try {
    pm = resolvePackageManager(monorepo.root).pm;
  } catch {
    pm = undefined;
  }

  for (const dir of scanDirs) {
    try {
      const items = await getOutdatedPackages(dir, pm);
      for (const item of items) {
        const key = `${item.name}@${item.current}->${item.latest}`;
        if (!seenOutdated.has(key)) {
          seenOutdated.set(key, item);
        }
      }
    } catch {
      // A workspace with no dependencies or unreadable manifest should not abort the fleet summary
    }
  }
  const outdated = [...seenOutdated.values()];

  outdatedSpinner.succeed(`Found ${outdated.length} outdated packages across workspaces`);

  if (json) {
    writeJson(buildWorkspacesReport(monorepo, outdated));
    return;
  }

  // Human-readable output
  console.log(chalk.bold("\n📦 Workspaces:\n"));

  for (const workspace of monorepo.workspaces) {
    const depCount = Object.keys({
      ...workspace.packageJson.dependencies,
      ...workspace.packageJson.devDependencies,
    }).length;

    console.log(`  ${chalk.cyan(workspace.name)}`);
    console.log(chalk.gray(`    ${workspace.path}`));
    console.log(chalk.gray(`    ${depCount} dependencies`));
  }

  for (const bad of monorepo.invalidWorkspaces ?? []) {
    console.log(chalk.yellow(`  ⚠ Skipped ${bad.path}: ${bad.reason}`));
  }

  // Find shared dependencies with version conflicts
  const conflicts = Array.from(allDeps.entries()).filter(([, info]) => info.workspaces.length > 1 && info.hasConflict);

  if (conflicts.length > 0) {
    console.log(chalk.bold.yellow("\n⚠️  Version conflicts:\n"));

    for (const [name, info] of conflicts) {
      console.log(`  ${chalk.red(name)}: ${info.version}`);
      console.log(chalk.gray(`    Used in: ${info.workspaces.join(", ")}`));
    }
  }

  // Show outdated if any
  if (outdated.length > 0) {
    console.log(chalk.bold("\n📋 Outdated dependencies:\n"));

    for (const pkg of outdated.slice(0, 10)) {
      const inWorkspaces = allDeps.get(pkg.name);
      const workspaceInfo = inWorkspaces ? chalk.gray(` (${inWorkspaces.workspaces.length} workspaces)`) : "";

      console.log(`  ${chalk.cyan(pkg.name)} ${pkg.current} → ${chalk.green(pkg.latest)}${workspaceInfo}`);
    }

    if (outdated.length > 10) {
      console.log(chalk.gray(`\n  ... and ${outdated.length - 10} more`));
    }
  }

  const exampleWs =
    monorepo.workspaces.length > 0
      ? path.relative(monorepo.root, monorepo.workspaces[0].path).split(path.sep).join("/") || "<workspace-path>"
      : "<workspace-path>";
  console.log(chalk.bold("\nCommands (per workspace):\n"));
  console.log(chalk.gray(`  upshift upgrade --all-minor --isolate --cwd ${exampleWs}   Upgrade one workspace safely`));
  console.log(chalk.gray(`  upshift scan --cwd ${exampleWs}                            Scan a specific workspace`));
  console.log("");
}

export type WorkspacesScoreReport = {
  monorepo: { type: MonorepoInfo["type"]; root: string; workspaceCount: number };
  workspaces: Array<{
    name: string;
    path: string;
    /** "unknown": the vulnerability audit did not finish, so there is no grade (the reason is in `error`). */
    status: "scored" | "unknown" | "skipped" | "error";
    score: HealthScore | null;
    error: string | null;
  }>;
  /** Over the scored workspaces only; compare `scoredCount` with `monorepo.workspaceCount`. */
  average: { score: number; grade: HealthGrade; scoredCount: number } | null;
};

export async function runWorkspacesScore(cwd: string, json = false): Promise<void> {
  const { runScanForSuggest } = await import("../lib/scan.js");

  const monorepo = resolveMonorepo(cwd);
  const report: WorkspacesScoreReport = {
    monorepo: { type: monorepo.type, root: monorepo.root, workspaceCount: monorepo.workspaces.length },
    workspaces: [],
    average: null,
  };

  if (monorepo.type === "none") {
    if (json) {
      writeJson(report);
      return;
    }
    console.log(chalk.yellow("Not a monorepo - use `upshift radar --score` for single projects."));
    return;
  }

  if (!json) console.log(chalk.bold(`\n  Health Scores - ${monorepo.workspaces.length} workspaces\n`));

  let totalScore = 0;
  let scoredCount = 0;

  for (const ws of monorepo.workspaces) {
    const spinner = ora({ text: `  Scoring ${ws.name}...`, isSilent: json }).start();
    try {
      const data = await runScanForSuggest(ws.path);
      if (!data) {
        spinner.warn(`  ${ws.name} - skipped (no package data)`);
        report.workspaces.push({ name: ws.name, path: ws.path, status: "skipped", score: null, error: null });
        continue;
      }

      const result = computeHealthScore(data.outdated, summarizeVulnerabilityCounts(data.vulnerabilities));
      if (result.score === null) {
        const reason = auditUnknownReason(data.auditError);
        spinner.warn(`  ${ws.name} - grade unknown (${reason})`);
        report.workspaces.push({ name: ws.name, path: ws.path, status: "unknown", score: result, error: reason });
        continue;
      }
      report.workspaces.push({ name: ws.name, path: ws.path, status: "scored", score: result, error: null });
      totalScore += result.score;
      scoredCount++;

      spinner.stop();
      if (!json) {
        const colorFn = gradeColor(result.grade);
        const bar = "█".repeat(Math.round(result.score / 10)) + "░".repeat(10 - Math.round(result.score / 10));
        console.log(`  ${colorFn(`${result.grade} ${result.score}/100`)}  ${chalk.gray(`[${bar}]`)}  ${ws.name}`);
        if (result.outdatedCount > 0 || result.vulnCount > 0) {
          console.log(
            chalk.gray(
              `          ${result.outdatedCount} outdated · ${result.vulnCount} vulns · ${result.majorOutdated} major gaps`
            )
          );
        }
      }
    } catch (err) {
      spinner.warn(`  ${ws.name} - error`);
      report.workspaces.push({
        name: ws.name,
        path: ws.path,
        status: "error",
        score: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (scoredCount > 0) {
    const avg = Math.round(totalScore / scoredCount);
    report.average = { score: avg, grade: gradeFor(avg), scoredCount };
  }

  if (json) {
    writeJson(report);
    return;
  }

  if (report.average) {
    const colorFn = gradeColor(report.average.grade);
    console.log("");
    const total = monorepo.workspaces.length;
    const partial = scoredCount < total ? chalk.yellow(`  (${scoredCount} of ${total} workspaces scored)`) : "";
    console.log(
      `  ${chalk.bold("Fleet average:")} ${colorFn(`${report.average.grade} ${report.average.score}/100`)}${partial}`
    );
  } else {
    console.log("");
    console.log(`  ${chalk.bold("Fleet average:")} ${chalk.yellow("unknown")}  (no workspace could be scored)`);
  }
  console.log("");
}

function gradeColor(grade: string): (s: string) => string {
  if (grade === "A") return chalk.green;
  if (grade === "B") return chalk.cyan;
  if (grade === "C") return chalk.yellow;
  return chalk.red;
}
