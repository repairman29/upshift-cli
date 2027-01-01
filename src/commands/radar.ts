import { Command } from "commander";
import chalk from "chalk";
import { computeHealthScore, summarizeVulnerabilityCounts } from "../lib/health-score.js";
import { writeJson, writeJsonError } from "../lib/json-output.js";
import ora from "ora";
import { runScanForSuggest } from "../lib/scan.js";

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
