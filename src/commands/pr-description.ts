import { Command } from "commander";
import chalk from "chalk";
import { isDowngrade, isMajorBump } from "../lib/version-bump-kind.js";
import ora from "ora";
import { runScanData, type VulnerabilitySummary } from "../lib/scan.js";
import { copyToClipboard } from "../lib/clipboard.js";
import { collectExclude, formatExcluded, partitionExcluded, resolveExcludePatterns } from "../lib/exclude.js";
import { summarizeVulnerabilityCounts } from "../lib/health-score.js";
import { auditUnknownReason, type AuditFailure } from "../lib/vulnerability-audit.js";
import type { BatchReport } from "../lib/batch-upgrade.js";

export function prDescriptionCommand(): Command {
  return new Command("pr-description")
    .description("Generate a PR description for pending dependency upgrades")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--clipboard", "Copy output to clipboard (macOS/Linux/Windows)")
    .option("--output <file>", "Write to file instead of stdout")
    .option("--title <title>", "PR title override")
    .option(
      "--from-report <file>",
      "Describe what an `upshift upgrade --report <file>` run actually changed (instead of pending upgrades)"
    )
    .option(
      "--exclude <pattern>",
      "Leave packages out of the description (name or glob like @types/*; repeatable or comma-separated). Adds to .upshiftrc.json exclude/ignore",
      collectExclude,
      []
    )
    .action(async (options) => {
      if (options.fromReport) {
        const { readFileSync, writeFileSync } = await import("fs");
        let report: BatchReport;
        try {
          report = parseBatchReport(readFileSync(options.fromReport, "utf8"));
        } catch (err) {
          console.error(`Error: cannot read report ${options.fromReport}: ${err instanceof Error ? err.message : err}`);
          process.exit(1);
        }
        const description = buildReportDescription(report, options.title);
        if (options.output) {
          writeFileSync(options.output, description, "utf8");
          console.log(chalk.green(`✔ PR description written to ${options.output}`));
        } else {
          process.stdout.write(description + "\n");
        }
        return;
      }

      const spinner = ora("Scanning for pending upgrades...").start();

      try {
        const data = await runScanData(options.cwd);
        spinner.stop();

        // Same packages as `plan` and batch `upgrade`: no excluded ones, no downgrades.
        const { kept, excluded } = partitionExcluded(
          data.outdated,
          resolveExcludePatterns(options.cwd, "pr-description", options.exclude ?? [])
        );
        const outdated = kept.filter((pkg) => !isDowngrade(pkg.current || pkg.wanted, pkg.latest));
        // On stderr: stdout is the PR body.
        if (excluded.length) console.error(chalk.gray(formatExcluded(excluded)));

        if (outdated.length === 0) {
          console.log(chalk.gray("No outdated dependencies found."));
          return;
        }

        const description = buildPRDescription(outdated, data.vulnerabilities, options.title, data.auditError);

        if (options.output) {
          const { writeFileSync } = await import("fs");
          writeFileSync(options.output, description, "utf8");
          console.log(chalk.green(`✔ PR description written to ${options.output}`));
        } else if (options.clipboard) {
          try {
            await copyToClipboard(description);
            console.log(chalk.green("✔ PR description copied to clipboard."));
          } catch {
            process.stdout.write(description + "\n");
            console.log(chalk.yellow("\n(Could not copy to clipboard - output above)"));
          }
        } else {
          process.stdout.write(description + "\n");
        }
      } catch (err) {
        spinner.fail("Failed");
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}

export function buildPRDescription(
  outdated: Array<{ name: string; current: string; latest: string; type?: string }>,
  vulns: VulnerabilitySummary | null,
  titleOverride?: string,
  auditError?: AuditFailure
): string {
  // This read fields the scan never returns, so the vulnerability note never appeared.
  const totals = summarizeVulnerabilityCounts(vulns);
  const { vulnerabilityCount: vulnCount, criticalCount } = totals ?? { vulnerabilityCount: 0, criticalCount: 0 };

  // Separate major vs minor/patch
  const major: typeof outdated = [];
  const minorPatch: typeof outdated = [];
  for (const pkg of outdated) {
    if (isMajorBump(pkg.current, pkg.latest)) {
      major.push(pkg);
    } else {
      minorPatch.push(pkg);
    }
  }

  const title =
    titleOverride ??
    (major.length > 0
      ? `chore: upgrade ${major
          .slice(0, 2)
          .map((p) => p.name)
          .join(", ")}${major.length > 2 ? ` and ${major.length - 2} more` : ""} (major)`
      : `chore: update ${outdated.length} dependenc${outdated.length !== 1 ? "ies" : "y"} (minor/patch)`);

  const lines: string[] = [];
  lines.push(`## ${title}`);
  lines.push("");

  if (!totals) {
    lines.push(
      `> ⚠️ **Vulnerability status unknown:** the dependency audit did not complete (${auditUnknownReason(auditError)}). Run an audit before merging.`
    );
    lines.push("");
  }

  if (vulnCount > 0) {
    lines.push(
      `> ⚠️ The dependency audit reports **${vulnCount} known vulnerabilit${vulnCount !== 1 ? "ies" : "y"}**${criticalCount > 0 ? ` (${criticalCount} critical)` : ""} before this update. Re-run \`upshift audit\` after it to see what remains.`
    );
    lines.push("");
  }

  lines.push("### What changed");
  lines.push("");

  if (major.length > 0) {
    lines.push("**Major upgrades** (may contain breaking changes - review changelog before merging):");
    lines.push("");
    for (const pkg of major) {
      lines.push(
        `- \`${pkg.name}\` ${pkg.current} → **${pkg.latest}** ([changelog](https://www.npmjs.com/package/${pkg.name}?activeTab=versions))`
      );
    }
    lines.push("");
  }

  if (minorPatch.length > 0) {
    lines.push(`**Minor / patch upgrades** (${minorPatch.length} package${minorPatch.length !== 1 ? "s" : ""}):`);
    lines.push("");
    for (const pkg of minorPatch) {
      lines.push(`- \`${pkg.name}\` ${pkg.current} → ${pkg.latest}`);
    }
    lines.push("");
  }

  lines.push("### Testing");
  lines.push("");
  lines.push("- [ ] `npm test` passes");
  lines.push("- [ ] No runtime errors in dev");
  if (major.length > 0) lines.push("- [ ] Breaking change migration guide reviewed for each major upgrade");
  lines.push("- [ ] Dependency audit clean: `upshift audit`");
  lines.push("");
  lines.push("---");
  lines.push("*Generated by [Upshift CLI](https://github.com/repairman29/upshift-cli) - `upshift pr-description`*");

  return lines.join("\n");
}

/** Parse and minimally validate a batch upgrade report (schemaVersion 1). */
export function parseBatchReport(raw: string): BatchReport {
  const data = JSON.parse(raw) as Partial<BatchReport>;
  if (data?.schemaVersion !== 1 || !Array.isArray(data.upgraded) || !Array.isArray(data.failed)) {
    throw new Error("not an upshift batch report (expected schemaVersion 1 with upgraded/failed arrays)");
  }
  return data as BatchReport;
}

/** A PR body for what a batch run actually landed, plus what it held back and why. */
export function buildReportDescription(report: BatchReport, titleOverride?: string): string {
  const n = report.upgraded.length;
  const flag = report.mode === "all" ? "--all" : `--all-${report.mode}`;
  const what = { all: "upgrade", minor: "minor/patch upgrades for", patch: "patch upgrades for" }[report.mode];
  const title =
    titleOverride ??
    (n === 0
      ? "chore(deps): no dependency upgrades landed"
      : `chore(deps): ${what} ${n} dependenc${n === 1 ? "y" : "ies"}`);
  const testLine: Record<BatchReport["tests"], string> = {
    passed: report.isolate
      ? "Tests passed after each upgrade (tested one package at a time)."
      : "Tests passed after the upgrade.",
    failed: report.isolate
      ? "Each upgrade was tested on its own; the ones that failed were reverted (see Held back)."
      : "Tests failed and the batch was rolled back.",
    skipped: "Tests were skipped (`--skip-tests`) - run them before merging.",
    none: "No test command was found - verify manually before merging.",
    "not-run": "Tests were not run.",
  };

  const lines: string[] = [`## ${title}`, ""];
  if (n > 0) {
    lines.push("### Upgraded", "", "| Package | From | To | Type |", "|---|---|---|---|");
    for (const u of report.upgraded) lines.push(`| \`${u.name}\` | ${u.from} | ${u.to} | ${u.type} |`);
    lines.push("");
  }
  if (report.failed.length > 0) {
    lines.push("### Held back", "");
    for (const f of report.failed) {
      const why =
        f.stage === "test"
          ? "tests failed"
          : f.stage === "peer"
            ? "peer-dependency conflict"
            : f.stage === "skipped"
              ? "not attempted"
              : "install failed";
      lines.push(`- \`${f.name}\` ${f.from} → ${f.to} (${f.type}): ${why} - ${oneLine(f.reason)}`);
    }
    lines.push(
      "",
      "Investigate with `upshift explain <package>` or upgrade one at a time with `upshift upgrade <package>`.",
      ""
    );
  }
  lines.push("### Testing", "", testLine[report.tests], "");
  lines.push(
    "---",
    `*Generated by [Upshift CLI](https://github.com/repairman29/upshift-cli) - \`upshift upgrade ${flag} --report\`*`
  );
  return lines.join("\n");
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}
