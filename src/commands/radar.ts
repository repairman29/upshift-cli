import { Command } from "commander";
import chalk from "chalk";
import { computeHealthScore, summarizeVulnerabilityCounts, type UnknownHealthScore } from "../lib/health-score.js";
import { writeJson, writeJsonError } from "../lib/json-output.js";
import ora from "ora";
import { runScanForSuggest } from "../lib/scan.js";
import { auditUnknownReason } from "../lib/vulnerability-audit.js";

export function radarCommand(): Command {
  return new Command("radar")
    .description("Compute local dependency health score (0-100, grade A-F)")
    .option("--score", "Compute and display a local dependency health score (0-100; default)")
    .option("--no-open", "Deprecated no-op (radar always runs locally)")
    .option("--cwd <path>", "Project directory to score", process.cwd())
    .option("--json", "Output score as JSON")
    .action(async (options) => {
      await runRadarScore(options);
    });
}

function gradeColor(grade: string): (s: string) => string {
  if (grade === "A") return chalk.green;
  if (grade === "B") return chalk.cyan;
  if (grade === "C") return chalk.yellow;
  return chalk.red;
}

function renderUnknownScore(result: UnknownHealthScore, reason: string): void {
  console.log("");
  console.log(chalk.bold("  Dependency Health Score"));
  console.log("");
  console.log(`  Grade: ${chalk.yellow("unknown")}  ${chalk.gray("(no score without a vulnerability audit)")}`);
  console.log("");
  console.log(chalk.yellow(`  Vulnerabilities: unknown (${reason})`));
  if (result.details.length > 0) {
    console.log("");
    console.log(chalk.gray("  Known deductions:"));
    for (const d of result.details) console.log(chalk.gray(`    ${d}`));
  }
  console.log("");
  console.log(
    chalk.gray(`  Packages: ${result.outdatedCount} outdated (${result.majorOutdated} major gaps) · audit unknown`)
  );
  console.log("");
}

async function runRadarScore(options: { cwd: string; json?: boolean }) {
  const spinner = ora({ text: "Computing dependency health score...", isSilent: Boolean(options.json) }).start();

  try {
    const data = await runScanForSuggest(options.cwd);
    spinner.stop();

    if (!data) {
      const message = "Could not read dependencies. Make sure you're in a Node.js project.";
      if (options.json) writeJsonError(message, "NO_DEPENDENCY_DATA");
      else console.error(chalk.red(message));
      process.exit(1);
    }

    const vulns = summarizeVulnerabilityCounts(data.vulnerabilities);
    const result = computeHealthScore(data.outdated, vulns);

    if (result.score === null) {
      // No score: whether this fails a CI job depends on the cause. A package manager Upshift cannot
      // audit is a standing limitation; an audit that should have worked and didn't is a failure.
      const failed = data.auditError?.code !== "AUDIT_UNSUPPORTED";
      if (options.json) writeJson({ ...result, ...(data.auditError ? { auditError: data.auditError } : {}) });
      else renderUnknownScore(result, auditUnknownReason(data.auditError));
      if (failed) process.exitCode = 1;
      return;
    }

    if (options.json) {
      writeJson(result);
      return;
    }

    const colorFn = gradeColor(result.grade);
    const bar = "█".repeat(Math.round(result.score / 5)) + "░".repeat(20 - Math.round(result.score / 5));

    console.log("");
    console.log(chalk.bold("  Dependency Health Score"));
    console.log("");
    console.log(`  ${colorFn(`${result.score}/100`)}  Grade: ${colorFn(result.grade)}  ${chalk.gray(`[${bar}]`)}`);
    console.log("");
    if (result.details.length > 0) {
      console.log(chalk.gray("  Deductions:"));
      for (const d of result.details) {
        console.log(chalk.gray(`    ${d}`));
      }
      console.log("");
    } else {
      console.log(chalk.green("  No issues detected - all dependencies up to date!"));
      console.log("");
    }
    console.log(
      chalk.gray(
        `  Packages: ${result.outdatedCount} outdated (${result.majorOutdated} major gaps) · ${result.vulnCount} vulnerabilities (${result.criticalCount} critical)`
      )
    );
    console.log("");

    if (result.score < 75) {
      console.log(chalk.yellow("  Next steps:"));
      if (result.criticalCount > 0)
        console.log(chalk.yellow("    upshift audit --ai           # remediation plan for vulnerabilities"));
      if (result.majorOutdated > 0)
        console.log(chalk.yellow("    upshift migrate <pkg>        # guided major-version upgrade"));
      console.log(chalk.yellow("    upshift upgrade --all-minor  # safe minor/patch upgrades"));
      console.log("");
    }

    // Exit with non-zero if grade is D or F (useful for CI)
    if (result.score < 40) process.exit(1);
  } catch (err) {
    spinner.fail("Score computation failed");
    if (options.json) writeJsonError(err, "SCORE_FAILED");
    else console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
