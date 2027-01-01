import { Command } from "commander";
import { existsSync, writeFileSync } from "fs";
import path from "path";
import chalk from "chalk";
import { CONFIG_FILES, createConfigTemplate } from "../lib/config.js";

export function initCommand(): Command {
  return new Command("init")
    .description("Create a .upshiftrc.json config file")
    .option("--force", "Overwrite existing config file")
    .action(async (options) => {
      const cwd = process.cwd();
      const configPath = path.join(cwd, ".upshiftrc.json");

      if (existsSync(configPath) && !options.force) {
        console.log(chalk.yellow("Config file already exists: .upshiftrc.json"));
        console.log(chalk.gray("Use --force to overwrite."));
        return;
      }

      // .upshiftrc.json takes precedence over the other config filenames, so creating it next to
      // an existing .upshiftrc / upshift.config.json would silently disable that file's settings.
      const shadowed = findShadowedConfigFiles(cwd);
      if (shadowed.length > 0 && !options.force) {
        console.log(chalk.yellow(`Config file already exists: ${shadowed.join(", ")}`));
        console.log(
          chalk.gray(
            "Creating .upshiftrc.json would take precedence over it and ignore its settings. Use --force to create anyway."
          )
        );
        return;
      }

      const template = createConfigTemplate();
      writeFileSync(configPath, template, "utf8");

      console.log(chalk.green("✔ Created .upshiftrc.json"));
      if (shadowed.length > 0) {
        console.warn(
          chalk.yellow(`Warning: ${shadowed.join(", ")} is now ignored (.upshiftrc.json takes precedence).`)
        );
      }
      console.log("");
      console.log(chalk.bold("  Getting started with Upshift:"));
      console.log("");
      console.log(chalk.cyan("  Core workflow"));
      console.log(chalk.gray("    upshift scan              ") + "Scan for outdated packages + vulnerabilities");
      console.log(chalk.gray("    upshift radar             ") + "Get A-F dependency health score");
      console.log(chalk.gray("    upshift upgrade <pkg>     ") + "Safe single-package upgrade with rollback");
      console.log(chalk.gray("    upshift migrate <pkg>     ") + "AST-aware major version migration");
      console.log(chalk.gray("    upshift audit --ai        ") + "AI-powered vulnerability remediation");
      console.log("");
      console.log(chalk.cyan("  Analysis"));
      console.log(chalk.gray("    upshift explain <pkg>     ") + "Explain a package and its upgrade risk");
      console.log(chalk.gray("    upshift debt              ") + "Calculate total upgrade debt (hours + cost)");
      console.log(chalk.gray("    upshift license           ") + "License compliance scan");
      console.log(chalk.gray("    upshift changelog <pkg>   ") + "Fetch release notes from GitHub");
      console.log(chalk.gray("    upshift sbom              ") + "Export CycloneDX SBOM");
      console.log(chalk.gray("    upshift badge             ") + "Generate README health badge");
      console.log(chalk.gray("    upshift compare <pkg> A B ") + "Side-by-side version comparison");
      console.log(chalk.gray("    upshift suggest           ") + "Ranked low-risk upgrade suggestions");
      console.log(chalk.gray("    upshift doctor            ") + "Diagnose environment and configuration");
      console.log("");
      console.log(chalk.cyan("  Automation"));
      console.log(chalk.gray("    upshift schedule install  ") + "Add GitHub Actions workflow for scheduled scans");
      console.log(chalk.gray("    upshift notify --slack    ") + "Send scan results to Slack");
      console.log(chalk.gray("    upshift pr-description    ") + "Generate PR description for pending upgrades");
      console.log(chalk.gray("    upshift release           ") + "Generate CHANGELOG from git history");
      console.log(chalk.gray("    upshift workspaces --score") + "Monorepo fleet health scores");
      console.log("");
      console.log(chalk.gray("  Edit .upshiftrc.json to customize behavior."));
      console.log(chalk.gray("  Docs: https://github.com/repairman29/upshift-cli#readme"));
      console.log("");
    });
}

/** Existing lower-precedence config files that a new .upshiftrc.json would shadow. */
export function findShadowedConfigFiles(cwd: string): string[] {
  return CONFIG_FILES.filter((f) => f !== ".upshiftrc.json" && existsSync(path.join(cwd, f)));
}
