/**
 * upshift doctor
 *
 * Diagnose the local Upshift environment: check Node version, CLI install,
 * package manager detection, Git, BYOK/local AI provider, config validity, and webhooks.
 */
import { Command } from "commander";
import chalk from "chalk";
import { execSync } from "child_process";
import { resolveAIProvider } from "../lib/ai.js";
import { resolvePackageManager } from "../lib/package-manager.js";
import { getCliVersion } from "../lib/version.js";
import * as fs from "fs";
import * as path from "path";
import semver from "semver";

/** Keep in sync with "engines.node" in package.json (the oldest Node the runtime deps support). */
export const MIN_NODE_VERSION = "20.17.0";

export function checkNodeVersion(version: string): Pick<Check, "status" | "detail"> {
  const v = semver.coerce(version);
  if (v && semver.gte(v, MIN_NODE_VERSION)) return { status: "ok", detail: `${version} — supported` };
  return { status: "fail", detail: `${version} — Node ${MIN_NODE_VERSION}+ required` };
}

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail" | "info";
  detail: string;
}

export function doctorCommand(): Command {
  return new Command("doctor")
    .description("Diagnose your Upshift environment and configuration")
    .option("--cwd <path>", "Project directory to diagnose", process.cwd())
    .option("--json", "Output as JSON")
    .action(async (options) => {
      const cwd = path.resolve(options.cwd);
      const checks: Check[] = [];

      // 1. Node.js version
      checks.push({ name: "Node.js version", ...checkNodeVersion(process.version) });

      // 2. Upshift CLI version
      const cliVersion = getCliVersion();
      checks.push({
        name: "Upshift CLI",
        status: cliVersion !== "0.0.0-unknown" ? "ok" : "info",
        detail: `v${cliVersion}`,
      });

      // 3. Package manager detection
      const pkgJsonPath = path.join(cwd, "package.json");
      if (fs.existsSync(pkgJsonPath)) {
        try {
          const { pm, lockRoot } = resolvePackageManager(cwd);
          const where = path.resolve(lockRoot) !== path.resolve(cwd) ? ` (lockfile at workspace root ${lockRoot})` : "";
          checks.push({ name: "Package manager", status: "ok", detail: `Detected: ${pm}${where}` });
        } catch (err) {
          checks.push({
            name: "Package manager",
            status: "warn",
            detail: err instanceof Error ? err.message : "Could not detect package manager",
          });
        }
      } else {
        checks.push({
          name: "Package manager",
          status: "warn",
          detail: "No package.json found in cwd - run from project root",
        });
      }

      // 4. Git availability (rollback uses .upshift/backups; git is optional for upshift release & dirty-tree checks)
      try {
        const gitVersion = execSync("git --version", { stdio: ["pipe", "pipe", "pipe"] })
          .toString()
          .trim();
        checks.push({ name: "Git", status: "ok", detail: gitVersion });
      } catch {
        checks.push({
          name: "Git",
          status: "info",
          detail:
            "Not found - optional (`upshift release` uses git history; `upshift rollback` uses `.upshift/backups`)",
        });
      }

      // 5. AI provider (BYOK / local)
      try {
        const aiProvider = resolveAIProvider();
        if (aiProvider) {
          const modelLabel = aiProvider.model || "auto (/v1/models)";
          checks.push({
            name: "AI provider",
            status: "ok",
            detail: `${aiProvider.label} (${modelLabel}) - free & unmetered`,
          });
        } else {
          checks.push({
            name: "AI provider",
            status: "info",
            detail:
              "Not configured - set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_BASE_URL/OLLAMA_HOST (free & unmetered)",
          });
        }
      } catch (err) {
        checks.push({
          name: "AI provider",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      // 6. Config file
      const configPath = path.join(cwd, ".upshiftrc.json");
      if (fs.existsSync(configPath)) {
        try {
          const config = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
          const keys = Object.keys(config).join(", ") || "empty";
          checks.push({ name: ".upshiftrc.json", status: "ok", detail: `Found - keys: ${keys}` });
        } catch {
          checks.push({
            name: ".upshiftrc.json",
            status: "fail",
            detail: "Found but contains invalid JSON - run: upshift init --force",
          });
        }
      } else {
        checks.push({ name: ".upshiftrc.json", status: "info", detail: "Not found - run `upshift init` to create" });
      }

      // 7. Slack/Discord notify (optional)
      const slackSet = !!process.env.UPSHIFT_SLACK_WEBHOOK;
      const discordSet = !!process.env.UPSHIFT_DISCORD_WEBHOOK;
      if (slackSet || discordSet) {
        const channels = [slackSet && "Slack", discordSet && "Discord"].filter(Boolean).join(", ");
        checks.push({ name: "Notifications", status: "ok", detail: `Configured: ${channels}` });
      } else {
        checks.push({
          name: "Notifications",
          status: "info",
          detail: "No webhook configured - run `upshift notify --test` to set up",
        });
      }

      if (options.json) {
        process.stdout.write(JSON.stringify({ checks }, null, 2) + "\n");
        const hasFail = checks.some((c) => c.status === "fail");
        if (hasFail) process.exit(1);
        return;
      }

      // Pretty output
      console.log("");
      console.log(chalk.bold("  Upshift Doctor"));
      console.log("");

      for (const check of checks) {
        const icon =
          check.status === "ok"
            ? chalk.green("✔")
            : check.status === "warn"
              ? chalk.yellow("⚠")
              : check.status === "fail"
                ? chalk.red("✖")
                : chalk.gray("ℹ");
        const label = check.name.padEnd(24);
        console.log(`  ${icon}  ${chalk.gray(label)}  ${check.detail}`);
      }

      const fails = checks.filter((c) => c.status === "fail");
      const warns = checks.filter((c) => c.status === "warn");

      console.log("");
      if (fails.length > 0) {
        console.log(chalk.red(`  ${fails.length} error${fails.length !== 1 ? "s" : ""} need attention.`));
        process.exit(1);
      } else if (warns.length > 0) {
        console.log(
          chalk.yellow(`  ${warns.length} warning${warns.length !== 1 ? "s" : ""} - some features may be limited.`)
        );
      } else {
        console.log(chalk.green("  All checks passed!"));
      }
      console.log("");
    });
}
