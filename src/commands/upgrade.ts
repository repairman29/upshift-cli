import { Command } from "commander";
import { runUpgrade } from "../lib/upgrade.js";
import { runBatchUpgrade, batchExitCode } from "../lib/batch-upgrade.js";
import { collectExclude, configExcludePatterns, excludeConfigDir, matchExclude } from "../lib/exclude.js";
import { loadConfig } from "../lib/config.js";
import { validateOrExit, fsPathSchema, packageNameSchema, versionSchema } from "../lib/validate.js";

export function upgradeCommand(): Command {
  const command = new Command("upgrade");
  command
    .description("Upgrade dependencies (single package or batch mode)")
    .argument("[package]", "Package name to upgrade (omit for batch mode)")
    .option("--to <version>", "Target version (default: latest)")
    .option("--all", "Upgrade all outdated packages to latest")
    .option("--all-minor", "Upgrade all packages with minor/patch updates")
    .option("--all-patch", "Upgrade all packages with patch updates only")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--dry-run", "Show planned changes without modifying files", false)
    .option("-y, --yes", "Skip confirmation prompts")
    .option("--skip-tests", "Skip running tests after upgrade")
    .option("--ignore-scripts", "Do not run lifecycle scripts during package installation")
    .option(
      "--isolate",
      "Batch mode (npm/yarn/pnpm/bun): install and test each package on its own (packages that only work together as one unit); revert only the ones that fail"
    )
    .option("--report <file>", "Batch mode: write a JSON report of planned, upgraded and failed packages")
    .option(
      "--exclude <pattern>",
      "Batch mode: skip packages (name or glob like @typescript-eslint/*; repeatable or comma-separated). Adds to .upshiftrc.json exclude/ignore",
      collectExclude,
      []
    )
    .addHelpText(
      "after",
      `
Exit codes:
  0  every planned upgrade landed (or there was nothing to do)
  1  an upgrade failed to install, tests failed, or the run was refused/aborted

Examples:
  upshift upgrade react                                 # one package, tests + auto-rollback
  upshift upgrade --all-minor --dry-run                 # preview minor/patch upgrades
  upshift upgrade --all-minor --isolate --yes --report upshift-report.json
                                                        # unattended (CI): keep what passes, report the rest
  upshift upgrade --all-minor --yes --exclude typescript,eslint --exclude "@typescript-eslint/*"
                                                        # leave linters/compilers alone (or list them in
                                                        # .upshiftrc.json "exclude": [...])`
    )
    .action(async (pkg, options) => {
      validateOrExit(fsPathSchema, options.cwd);
      if (options.report) validateOrExit(fsPathSchema, options.report);

      // Batch mode
      if (options.all || options.allMinor || options.allPatch) {
        if (pkg) {
          console.error(
            `Error: Pass either a package name or a batch flag, not both (got "${pkg}" with --all/--all-minor/--all-patch)`
          );
          process.exit(1);
        }
        const mode = options.all ? "all" : options.allMinor ? "minor" : "patch";
        try {
          const report = await runBatchUpgrade({
            cwd: options.cwd,
            mode,
            dryRun: options.dryRun,
            yes: options.yes,
            skipTests: options.skipTests,
            ignoreScripts: options.ignoreScripts,
            isolate: options.isolate,
            reportPath: options.report,
            exclude: options.exclude,
          });
          process.exitCode = batchExitCode(report);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown error";
          console.error(`Error: ${message}`);
          process.exit(1);
        }
        return;
      }

      // Single package mode
      if (options.isolate || options.report || options.exclude.length > 0) {
        console.error(
          "Error: --isolate, --report and --exclude only apply to batch mode (--all, --all-minor, --all-patch)"
        );
        process.exit(1);
      }
      if (!pkg) {
        console.error("Error: Package name required (or use --all, --all-minor, --all-patch for batch mode)");
        process.exit(1);
      }

      validateOrExit(packageNameSchema, pkg);
      if (options.to) validateOrExit(versionSchema, options.to);

      // Naming a package explicitly wins over the config's exclude list, but say so.
      const excludedBy = matchExclude(pkg, configExcludePatterns(loadConfig(excludeConfigDir(options.cwd)), "upgrade"));
      if (excludedBy) {
        console.error(
          `Warning: ${pkg} matches "${excludedBy}" in your config's exclude/ignore list; upgrading it because you named it explicitly.`
        );
      }

      try {
        await runUpgrade({
          cwd: options.cwd,
          packageName: pkg,
          toVersion: options.to,
          dryRun: options.dryRun,
          yes: options.yes,
          skipTests: options.skipTests,
          ignoreScripts: options.ignoreScripts,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        console.error(`Error: ${message}`);
        process.exit(1);
      }
    });

  return command;
}
