import { Command } from "commander";
import chalk from "chalk";
import { isMajorBump } from "../lib/version-bump-kind.js";
import ora from "ora";
import { runScanForSuggest, type VulnerabilitySummary } from "../lib/scan.js";
import { summarizeVulnerabilityCounts } from "../lib/health-score.js";
import { auditUnknownReason } from "../lib/vulnerability-audit.js";
import "../lib/color.js";

export const BADGE_STYLES = ["flat", "flat-square", "for-the-badge", "plastic", "social"] as const;

/**
 * Escape text for a shields.io static badge path segment (`/badge/<label>-<message>-<color>`).
 * Shields treats a single `-` as the segment separator and `_` as a space, so literal dashes and
 * underscores must be doubled *before* percent-encoding. Without this, `--label dev-deps` produced
 * a badge reading "dev" with the message "deps-95/100 A".
 */
export function shieldsEscape(text: string): string {
  return encodeURIComponent(text.replace(/-/g, "--").replace(/_/g, "__"));
}

/** Escape text used as Markdown image alt text (`![alt](url)`). */
export function escapeMarkdownAlt(text: string): string {
  return text.replace(/[\\[\]]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, " ");
}

/** Escape text used inside a double-quoted HTML attribute. */
export function escapeHtmlAttr(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildBadge(opts: {
  label: string;
  style: string;
  /** null: the vulnerability audit did not finish, so the badge reads "unknown". */
  score: number | null;
  grade: string;
  color: string;
}): {
  url: string;
  markdown: string;
  html: string;
} {
  const label = shieldsEscape(opts.label);
  const message = shieldsEscape(opts.score === null ? opts.grade : `${opts.score}/100 ${opts.grade}`);
  const url = `https://img.shields.io/badge/${label}-${message}-${opts.color}?style=${encodeURIComponent(opts.style)}`;
  return {
    url,
    markdown: `![${escapeMarkdownAlt(opts.label)}](${url})`,
    html: `<img src="${escapeHtmlAttr(url)}" alt="${escapeHtmlAttr(opts.label)}" />`,
  };
}

export function badgeCommand(): Command {
  return new Command("badge")
    .description("Generate a dependency health badge for your README")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--style <style>", "Badge style: flat | flat-square | for-the-badge", "flat")
    .option("--label <label>", "Badge label", "dependencies")
    .action(async (options) => {
      if (!(BADGE_STYLES as readonly string[]).includes(options.style)) {
        console.error(chalk.red(`Invalid --style "${options.style}". Use one of: ${BADGE_STYLES.join(", ")}.`));
        process.exit(1);
      }
      const spinner = ora("Computing health score...").start();

      try {
        const data = await runScanForSuggest(options.cwd);
        spinner.stop();

        if (!data) {
          console.error(chalk.red("Could not read dependencies."));
          process.exit(1);
        }

        const { score, grade, color } = computeBadgeScore(data.outdated, data.vulnerabilities);

        const {
          url: shieldsUrl,
          markdown,
          html,
        } = buildBadge({ label: options.label, style: options.style, score, grade, color });

        console.log("");
        console.log(chalk.bold("  Dependency Health Badge"));
        console.log("");
        console.log(chalk.cyan("  Shields.io URL:"));
        console.log(`  ${shieldsUrl}`);
        console.log("");
        console.log(chalk.cyan("  Markdown (paste in README.md):"));
        console.log(`  ${markdown}`);
        console.log("");
        console.log(chalk.cyan("  HTML:"));
        console.log(`  ${html}`);
        console.log("");
        if (score === null) {
          console.log(chalk.gray(`  Grade: unknown · ${data.outdated.length} outdated`));
          console.error(
            chalk.yellow(`  No score: vulnerabilities are unknown (${auditUnknownReason(data.auditError)})`)
          );
        } else {
          console.log(chalk.gray(`  Score: ${score}/100 · Grade: ${grade} · ${data.outdated.length} outdated`));
        }
        console.log("");
        console.log(chalk.gray("  Tip: run this in CI and commit the badge URL to keep it current."));
        console.log(chalk.gray("  Example: upshift badge >> .upshift-badge && git commit -am 'chore: update badge'"));
        console.log("");
      } catch (err) {
        spinner.fail("Badge generation failed");
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}

/**
 * Total and critical vulnerability counts from a scan's {@link VulnerabilitySummary}.
 * Thin wrapper over the shared {@link summarizeVulnerabilityCounts} (severity buckets only, so
 * npm's `total` key is never double-counted; junk values ignored; `items` fallback).
 * null when there is no audit result.
 */
export function badgeVulnCounts(vulns: VulnerabilitySummary | null | undefined): {
  total: number;
  critical: number;
} | null {
  const totals = summarizeVulnerabilityCounts(vulns);
  return totals && { total: totals.vulnerabilityCount, critical: totals.criticalCount };
}

export function computeBadgeScore(
  outdated: Array<{ current: string; latest: string }>,
  vulns: VulnerabilitySummary | null | undefined
): { score: number | null; grade: string; color: string } {
  const counts = badgeVulnCounts(vulns);
  if (!counts) return { score: null, grade: "unknown", color: "lightgrey" };

  let score = 100;
  // Previously this read `totalCount`/`criticalCount`, which VulnerabilitySummary does not have,
  // so vulnerabilities never affected the badge.
  const { total: vulnCount, critical: criticalCount } = counts;

  let majorOutdated = 0;
  for (const pkg of outdated) {
    if (isMajorBump(pkg.current, pkg.latest)) majorOutdated++;
  }

  score -= Math.min(40, criticalCount * 15);
  score -= Math.min(20, (vulnCount - criticalCount) * 5);
  score -= Math.min(20, majorOutdated * 4);
  score -= Math.min(10, Math.floor((outdated.length - majorOutdated) * 0.5));
  score = Math.min(100, Math.max(0, Math.round(score)));

  const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  const color =
    score >= 90 ? "brightgreen" : score >= 75 ? "green" : score >= 60 ? "yellow" : score >= 40 ? "orange" : "red";

  return { score, grade, color };
}
