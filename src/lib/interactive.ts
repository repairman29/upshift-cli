import chalk from "chalk";
import ora from "ora";
import { checkbox, select, confirm } from "@inquirer/prompts";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig, parseTestCommand } from "./config.js";
import { runTests as runProjectTests } from "./package-manager.js";
import { getUpgradeType, isDowngrade } from "./version-bump-kind.js";
import { tryAuditDependencies } from "./vulnerability-audit.js";

export type InteractiveOptions = {
  cwd: string;
};

type PackageInfo = {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  upgradeType: "major" | "minor" | "patch";
  hasVuln: boolean;
};

export async function runInteractive(options: InteractiveOptions): Promise<void> {
  console.clear();
  console.log(chalk.bold.cyan("\n  ⬆️  Upshift Interactive Mode\n"));

  const spinner = ora("Scanning dependencies...").start();

  try {
    // Get outdated packages
    const outdated = await getOutdatedPackages(options.cwd);
    const vulns = await getVulnerablePackages(options.cwd);

    if (outdated.length === 0) {
      spinner.succeed("All dependencies are up to date!");
      return;
    }

    // Mark packages with vulnerabilities
    const packages: PackageInfo[] = outdated.map((pkg) => ({
      ...pkg,
      hasVuln: vulns?.has(pkg.name) ?? false,
    }));

    spinner.succeed(`Found ${packages.length} outdated packages`);

    // Group by upgrade type
    const major = packages.filter((p) => p.upgradeType === "major");
    const minor = packages.filter((p) => p.upgradeType === "minor");
    const patch = packages.filter((p) => p.upgradeType === "patch");
    const withVulns = packages.filter((p) => p.hasVuln);

    // Show summary
    console.log("");
    console.log(chalk.gray("  Summary:"));
    if (major.length > 0) console.log(chalk.red(`    ${major.length} major updates`));
    if (minor.length > 0) console.log(chalk.yellow(`    ${minor.length} minor updates`));
    if (patch.length > 0) console.log(chalk.green(`    ${patch.length} patch updates`));
    if (withVulns.length > 0) console.log(chalk.red(`    ${withVulns.length} with vulnerabilities ⚠️`));
    if (!vulns) console.log(chalk.yellow("    vulnerabilities unknown (npm audit did not finish)"));
    console.log("");

    // Ask what to do
    const action = await select({
      message: "What would you like to do?",
      choices: [
        { name: "Select packages to upgrade", value: "select" },
        { name: `Upgrade all safe updates (${minor.length + patch.length} packages)`, value: "safe" },
        { name: `Upgrade all patches only (${patch.length} packages)`, value: "patch" },
        {
          name: `Fix vulnerabilities first (${vulns ? `${withVulns.length} packages` : "unknown, npm audit did not finish"})`,
          value: "vulns",
        },
        { name: "Upgrade everything to latest", value: "all" },
        { name: "Exit", value: "exit" },
      ],
    });

    if (action === "exit") {
      console.log(chalk.gray("\n  Goodbye!\n"));
      return;
    }

    let selectedPackages: PackageInfo[] = [];

    if (action === "select") {
      selectedPackages = await selectPackages(packages);
    } else if (action === "safe") {
      selectedPackages = [...minor, ...patch];
    } else if (action === "patch") {
      selectedPackages = patch;
    } else if (action === "vulns") {
      selectedPackages = withVulns;
    } else if (action === "all") {
      selectedPackages = packages;
    }

    if (selectedPackages.length === 0) {
      console.log(chalk.gray("\n  No packages selected.\n"));
      return;
    }

    // Show selected packages
    console.log(chalk.bold("\n  Selected packages:\n"));
    for (const pkg of selectedPackages) {
      const typeColor =
        pkg.upgradeType === "major" ? chalk.red : pkg.upgradeType === "minor" ? chalk.yellow : chalk.green;
      const vulnBadge = pkg.hasVuln ? chalk.red(" ⚠️ VULN") : "";
      console.log(
        `    ${chalk.cyan(pkg.name.padEnd(25))} ${pkg.current.padEnd(10)} → ${typeColor(pkg.latest.padEnd(10))}${vulnBadge}`
      );
    }
    console.log("");

    // Confirm
    const proceed = await confirm({
      message: `Upgrade ${selectedPackages.length} packages?`,
      default: true,
    });

    if (!proceed) {
      console.log(chalk.gray("\n  Cancelled.\n"));
      return;
    }

    // Ask about AI analysis
    const useAI = await confirm({
      message: "Run AI analysis for major upgrades? (free with your own API key or local model)",
      default: false,
    });

    // Upgrade packages
    await upgradePackages(options.cwd, selectedPackages, useAI);
  } catch (error) {
    spinner.fail("Error in interactive mode");
    throw error;
  }
}

async function getOutdatedPackages(cwd: string): Promise<Omit<PackageInfo, "hasVuln">[]> {
  const result = await runCommand("npm", ["outdated", "--json"], cwd, [0, 1]);
  return parseOutdatedJson(result.stdout);
}

/**
 * Parse `npm outdated --json` output. Tolerates:
 * - empty output (nothing outdated),
 * - entries installed ahead of `latest` (skipped: "upgrading" them would downgrade),
 * - entries missing `current` (declared but not installed) or `latest`/`wanted`,
 * - npm's `{ "error": { ... } }` payload and non-JSON output (clear error instead of a raw SyntaxError).
 * Workspace/monorepo output where a value is an array of per-location entries uses the first entry.
 */
export function parseOutdatedJson(stdout: string): Omit<PackageInfo, "hasVuln">[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Could not parse `npm outdated --json` output (is npm installed and the project valid?).");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

  const record = parsed as Record<string, unknown>;
  if (record.error && typeof record.error === "object") {
    const summary = (record.error as { summary?: unknown }).summary;
    throw new Error(`npm outdated failed: ${typeof summary === "string" && summary ? summary : "unknown error"}`);
  }

  const out: Omit<PackageInfo, "hasVuln">[] = [];
  for (const [name, raw] of Object.entries(record)) {
    const info = (Array.isArray(raw) ? raw[0] : raw) as
      { current?: unknown; wanted?: unknown; latest?: unknown } | undefined;
    if (!info || typeof info !== "object") continue;
    const latest = typeof info.latest === "string" ? info.latest : "";
    if (!latest) continue;
    const current = typeof info.current === "string" && info.current ? info.current : "MISSING";
    if (isDowngrade(current, latest)) continue; // installed from a newer dist-tag than `latest`
    const wanted = typeof info.wanted === "string" && info.wanted ? info.wanted : latest;
    out.push({ name, current, wanted, latest, upgradeType: getUpgradeType(current, latest) });
  }
  return out;
}

/** Names of vulnerable packages, or null when the audit did not finish. */
async function getVulnerablePackages(cwd: string): Promise<Set<string> | null> {
  const { vulnerabilities } = await tryAuditDependencies("npm", cwd);
  return vulnerabilities && new Set(vulnerabilities.items.map((item) => item.name));
}

async function selectPackages(packages: PackageInfo[]): Promise<PackageInfo[]> {
  const choices = packages.map((pkg) => {
    const typeColor =
      pkg.upgradeType === "major" ? chalk.red : pkg.upgradeType === "minor" ? chalk.yellow : chalk.green;
    const vulnBadge = pkg.hasVuln ? chalk.red(" ⚠️") : "";
    const label = `${pkg.name.padEnd(25)} ${pkg.current.padEnd(10)} → ${typeColor(pkg.latest.padEnd(10))}${vulnBadge}`;

    return {
      name: label,
      value: pkg.name,
      checked: pkg.hasVuln || pkg.upgradeType !== "major", // Pre-select safe updates and vulns
    };
  });

  const selected = await checkbox({
    message: "Select packages to upgrade (space to toggle, enter to confirm):",
    choices,
    pageSize: 15,
  });

  return packages.filter((p) => selected.includes(p.name));
}

async function upgradePackages(cwd: string, packages: PackageInfo[], useAI: boolean): Promise<void> {
  console.log("");

  let succeeded = 0;
  let failed = 0;

  for (const pkg of packages) {
    const spinner = ora(`Upgrading ${pkg.name}...`).start();

    // AI analysis for major upgrades
    if (useAI && pkg.upgradeType === "major") {
      spinner.text = `Analyzing ${pkg.name} with AI...`;
      try {
        const { runExplain } = await import("./explain.js");
        await runExplain({
          cwd,
          packageName: pkg.name,
          fromVersion: pkg.current,
          toVersion: pkg.latest,
          ai: true,
        });
      } catch {
        // Continue even if AI fails
      }
    }

    try {
      await runCommand("npm", ["install", `${pkg.name}@${pkg.latest}`], cwd);
      spinner.succeed(`${pkg.name} ${pkg.current} → ${pkg.latest}`);
      succeeded++;
    } catch {
      spinner.fail(`${pkg.name} failed`);
      failed++;
    }
  }

  // Summary
  console.log("");
  console.log(chalk.bold("  Upgrade Summary:"));
  console.log(chalk.green(`    ✔ ${succeeded} packages upgraded`));
  if (failed > 0) {
    console.log(chalk.red(`    ✖ ${failed} packages failed`));
  }

  // Run tests
  const customTestCommand = parseTestCommand(loadConfig(cwd).testCommand);
  const testScript = getTestScript(cwd);
  if (customTestCommand || testScript) {
    console.log("");
    const runTests = await confirm({
      message: "Run tests to verify upgrades?",
      default: true,
    });

    if (runTests) {
      const testSpinner = ora("Running tests...").start();
      try {
        await runProjectTests(cwd);
        testSpinner.succeed("Tests passed!");
      } catch {
        testSpinner.fail("Tests failed - consider rolling back with `upshift rollback`");
      }
    }
  }

  console.log(chalk.gray("\n  Done! Run `upshift rollback` to undo changes.\n"));
}

export function getTestScript(cwd: string): string | null {
  const packageJsonPath = path.join(cwd, "package.json");
  if (!existsSync(packageJsonPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { scripts?: Record<string, unknown> };
    const test = pkg?.scripts?.test;
    return typeof test === "string" && test.trim() ? test : null;
  } catch {
    // Malformed package.json: don't crash the summary step, just skip the test prompt.
    return null;
  }
}
