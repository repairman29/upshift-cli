import { Command } from "commander";
import chalk from "chalk";
import { classifyBump, isDowngrade } from "../lib/version-bump-kind.js";
import ora from "ora";
import { runScanData } from "../lib/scan.js";
import { formatCurrent, type CurrentSource } from "../lib/locked-versions.js";
import { writeJson, writeJsonError } from "../lib/json-output.js";
import { collectExclude, formatExcluded, partitionExcluded, resolveExcludePatterns } from "../lib/exclude.js";

/** Rough effort in engineer-hours to upgrade one package */
const UPGRADE_EFFORT = {
  patch: 0.25, // 15 min
  minor: 1, // 1 hr
  major: 8, // 1 day
  majorWithCodemod: 3, // 3 hrs if codemod available
};

/** Packages that have official codemods / migration tooling */
const HAS_CODEMOD = new Set([
  "react",
  "react-dom",
  "next",
  "vue",
  "@angular/core",
  "typescript",
  "@babel/core",
  "jest",
  "webpack",
  "vite",
  "eslint",
  "prettier",
  "tailwindcss",
]);

interface DebtEntry {
  name: string;
  current: string;
  /** Present when `current` was read from the lockfile/package.json (node_modules not installed). */
  currentSource?: CurrentSource;
  latest: string;
  bumpType: "patch" | "minor" | "major";
  hasCodemod: boolean;
  effortHours: number;
}

export function debtCommand(): Command {
  return new Command("debt")
    .description("Calculate upgrade debt: total engineering effort to reach latest")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--hourly-rate <rate>", "Engineer hourly rate in USD", "150")
    .option("--json", "Output as JSON")
    .option(
      "--exclude <pattern>",
      "Leave packages out of the debt (name or glob like @types/*; repeatable or comma-separated). Adds to .upshiftrc.json exclude/ignore",
      collectExclude,
      []
    )
    .addHelpText(
      "after",
      `
Examples:
  upshift debt                                          # effort and cost to reach latest
  upshift debt --json --hourly-rate 120
  upshift debt --exclude typescript --exclude "@typescript-eslint/*"
                                                        # or list them in .upshiftrc.json "exclude": [...]`
    )
    .action(async (options) => {
      const spinner = ora("Calculating upgrade debt...").start();

      try {
        // A failed scan is an error, not "no debt": runScanData throws with the real reason.
        const data = await runScanData(options.cwd, { vulnerabilities: false });
        spinner.stop();

        // Same exclusions as plan and batch upgrade: config exclude/ignore + --exclude (not scan.exclude).
        const { kept, excluded } = partitionExcluded(
          data.outdated,
          resolveExcludePatterns(options.cwd, "debt", options.exclude ?? [])
        );
        // Installed ahead of the registry's `latest` (e.g. from a beta tag): nothing to upgrade to.
        const outdated = kept.filter((pkg) => !isDowngrade(pkg.current || pkg.wanted, pkg.latest));
        // `excluded` only appears when something was excluded, so the schema is otherwise unchanged.
        const excludedJson = excluded.length ? { excluded } : {};
        const printExcluded = () => {
          if (excluded.length) console.log(chalk.gray(`  ${formatExcluded(excluded)}\n`));
        };

        const parsedRate = parseFloat(options.hourlyRate);
        const hourlyRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 150;

        if (outdated.length === 0) {
          if (options.json) {
            // Same schema as the non-empty case so consumers never have to special-case "no debt".
            writeJson({
              totalPackages: 0,
              totalHours: 0,
              totalCostUsd: 0,
              hourlyRate,
              breakdown: { major: 0, minor: 0, patch: 0 },
              entries: [],
              ...excludedJson,
            });
            return;
          }
          console.log(
            chalk.green(
              excluded.length
                ? "\n  ✔ No upgrade debt outside your excluded packages.\n"
                : "\n  ✔ No upgrade debt — all dependencies current.\n"
            )
          );
          printExcluded();
          return;
        }

        const entries: DebtEntry[] = [];

        for (const pkg of outdated) {
          // `current` is filled from the lockfile when node_modules is absent; if it is still unknown,
          // the in-range `wanted` version has the same major, so a 5→10 jump is never called "patch".
          const bumpType: DebtEntry["bumpType"] =
            classifyBump(pkg.current, pkg.latest) ?? classifyBump(pkg.wanted, pkg.latest) ?? "patch";

          const hasCodemod = HAS_CODEMOD.has(pkg.name);
          const effort =
            bumpType === "major"
              ? hasCodemod
                ? UPGRADE_EFFORT.majorWithCodemod
                : UPGRADE_EFFORT.major
              : bumpType === "minor"
                ? UPGRADE_EFFORT.minor
                : UPGRADE_EFFORT.patch;

          entries.push({
            name: pkg.name,
            current: pkg.current,
            ...(pkg.currentSource ? { currentSource: pkg.currentSource } : {}),
            latest: pkg.latest,
            bumpType,
            hasCodemod,
            effortHours: effort,
          });
        }

        const totalHours = entries.reduce((s, e) => s + e.effortHours, 0);
        const totalCost = totalHours * hourlyRate;
        const majorEntries = entries.filter((e) => e.bumpType === "major");
        const minorEntries = entries.filter((e) => e.bumpType === "minor");
        const patchEntries = entries.filter((e) => e.bumpType === "patch");

        if (options.json) {
          process.stdout.write(
            JSON.stringify(
              {
                totalPackages: entries.length,
                totalHours,
                totalCostUsd: totalCost,
                hourlyRate,
                breakdown: { major: majorEntries.length, minor: minorEntries.length, patch: patchEntries.length },
                entries,
                ...excludedJson,
              },
              null,
              2
            ) + "\n"
          );
          return;
        }

        const fmtHours = (h: number) =>
          h < 1 ? `${Math.round(h * 60)}m` : h < 24 ? `${h.toFixed(1)}h` : `${(h / 8).toFixed(1)}d`;
        const fmtCost = (c: number) =>
          `$${c.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
        const bar = (n: number, max: number, w = 16) => {
          const fill = max > 0 ? Math.round((n / max) * w) : 0;
          return "█".repeat(fill) + "░".repeat(w - fill);
        };

        const majorHours = majorEntries.reduce((s, e) => s + e.effortHours, 0);
        const minorHours = minorEntries.reduce((s, e) => s + e.effortHours, 0);
        const patchHours = patchEntries.reduce((s, e) => s + e.effortHours, 0);

        console.log("");
        console.log(chalk.bold("  Upgrade Debt Calculator"));
        console.log("");
        console.log(
          `  Total debt: ${chalk.red.bold(fmtHours(totalHours))}  (~${fmtCost(totalCost)} @ $${hourlyRate}/hr)`
        );
        console.log("");
        console.log(
          `  ${chalk.red(`Major  ${bar(majorEntries.length, entries.length)}`)}  ${majorEntries.length} pkg${majorEntries.length !== 1 ? "s" : ""}  ${fmtHours(majorHours)}`
        );
        console.log(
          `  ${chalk.yellow(`Minor  ${bar(minorEntries.length, entries.length)}`)}  ${minorEntries.length} pkg${minorEntries.length !== 1 ? "s" : ""}  ${fmtHours(minorHours)}`
        );
        console.log(
          `  ${chalk.gray(`Patch  ${bar(patchEntries.length, entries.length)}`)}  ${patchEntries.length} pkg${patchEntries.length !== 1 ? "s" : ""}  ${fmtHours(patchHours)}`
        );
        console.log("");

        if (majorEntries.length > 0) {
          console.log(chalk.bold("  High-effort major upgrades:"));
          const sorted = [...majorEntries].sort((a, b) => b.effortHours - a.effortHours);
          for (const e of sorted.slice(0, 6)) {
            const cm = e.hasCodemod ? chalk.cyan(" (codemod available)") : "";
            console.log(
              `    ${chalk.red(e.name.padEnd(28))} ${formatCurrent(e)} → ${e.latest}  ${fmtHours(e.effortHours)}${cm}`
            );
          }
          if (sorted.length > 6) console.log(chalk.gray(`    ... and ${sorted.length - 6} more`));
          console.log("");
        }

        console.log(chalk.gray("  Next steps:"));
        if (patchEntries.length > 0)
          console.log(chalk.gray(`    upshift upgrade --all-patch       # quick wins — ${fmtHours(patchHours)}`));
        if (majorEntries.some((e) => e.hasCodemod))
          console.log(chalk.gray(`    upshift migrate <pkg>             # guided major upgrade with codemod`));
        console.log(chalk.gray(`    upshift plan                       # dependency-ordered upgrade plan`));
        console.log("");
        printExcluded();
      } catch (err) {
        spinner.fail("Debt calculation failed");
        if (options.json) writeJsonError(err, "DEBT_FAILED");
        else console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
