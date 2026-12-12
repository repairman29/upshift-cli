import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { sendNotification, createScanNotification, type NotificationConfig } from "../lib/notifications.js";
import { getOutdatedPackages, resolvePackageManager, type PackageManager } from "../lib/package-manager.js";
import { getVulnerabilitySummaryForDirectory } from "../lib/scan.js";
import { validateOrExit, webhookUrlSchema } from "../lib/validate.js";

export function notifyCommand(): Command {
  return new Command("notify")
    .description("Send scan results to Slack, Discord, or webhook")
    .option("--slack <url>", "Slack webhook URL")
    .option("--discord <url>", "Discord webhook URL")
    .option("--webhook <url>", "Generic webhook URL")
    .option("--test", "Send a test notification")
    .option("--cwd <path>", "Project directory", process.cwd())
    .action(async (options) => {
      const emptyFlags = findEmptyChannelFlags(options);
      if (emptyFlags.length > 0) {
        // Typical cause: `--slack "${{ secrets.X }}"` in CI with the secret unset. Exiting 0 here
        // would make the scheduled workflow look green while nothing was ever delivered.
        console.error(
          `Error: ${emptyFlags.join(", ")} was given an empty URL (is the CI secret set?). No notification was sent.`
        );
        process.exit(1);
      }
      if (options.slack) validateOrExit(webhookUrlSchema, options.slack);
      if (options.discord) validateOrExit(webhookUrlSchema, options.discord);
      if (options.webhook) validateOrExit(webhookUrlSchema, options.webhook);

      try {
        await runNotify(options);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        console.error(`Error: ${message}`);
        process.exit(1);
      }
    });
}

/** Channel flags that were passed explicitly but with an empty/blank value. */
export function findEmptyChannelFlags(options: { slack?: unknown; discord?: unknown; webhook?: unknown }): string[] {
  const empty: string[] = [];
  for (const flag of ["slack", "discord", "webhook"] as const) {
    const value = options[flag];
    if (typeof value === "string" && value.trim() === "") empty.push(`--${flag}`);
  }
  return empty;
}

async function auditTotalsForNotify(
  cwd: string,
  pm: PackageManager
): Promise<{ vulnerabilityCount: number; criticalCount: number }> {
  return getVulnerabilitySummaryForDirectory(cwd, pm);
}

async function runNotify(options: {
  slack?: string;
  discord?: string;
  webhook?: string;
  test?: boolean;
  cwd: string;
}): Promise<void> {
  // Build config from options or environment
  const config: NotificationConfig = {};

  if (options.slack || process.env.UPSHIFT_SLACK_WEBHOOK) {
    config.slack = {
      webhookUrl: options.slack || process.env.UPSHIFT_SLACK_WEBHOOK!,
    };
  }

  if (options.discord || process.env.UPSHIFT_DISCORD_WEBHOOK) {
    config.discord = {
      webhookUrl: options.discord || process.env.UPSHIFT_DISCORD_WEBHOOK!,
    };
  }

  if (options.webhook || process.env.UPSHIFT_WEBHOOK_URL) {
    config.webhook = {
      url: options.webhook || process.env.UPSHIFT_WEBHOOK_URL!,
    };
  }

  if (!config.slack && !config.discord && !config.webhook) {
    // Nothing was sent: report on stderr and fail so CI doesn't treat a no-op as success.
    process.exitCode = 1;
    console.error(chalk.yellow("No notification channels configured; nothing was sent.\n"));
    console.log("Configure with:");
    console.log(chalk.cyan("  --slack <webhook-url>") + "     Slack incoming webhook");
    console.log(chalk.cyan("  --discord <webhook-url>") + "   Discord webhook");
    console.log(chalk.cyan("  --webhook <url>") + "           Generic HTTP POST");
    console.log("");
    console.log("Or set environment variables:");
    console.log(chalk.gray("  UPSHIFT_SLACK_WEBHOOK"));
    console.log(chalk.gray("  UPSHIFT_DISCORD_WEBHOOK"));
    console.log(chalk.gray("  UPSHIFT_WEBHOOK_URL"));
    return;
  }

  // Test mode
  if (options.test) {
    const spinner = ora("Sending test notification...").start();

    try {
      const results = await sendNotification(
        {
          title: "🧪 Upshift Test Notification",
          message: "This is a test notification from Upshift CLI.",
          level: "info",
          details: {
            outdatedCount: 5,
            vulnerabilityCount: 2,
            criticalCount: 1,
          },
        },
        config
      );

      const hasFailure = results.some((r) => !r.ok);
      if (hasFailure) {
        spinner.fail("Failed to send test notification");
      } else {
        spinner.succeed("Test notification sent!");
      }

      for (const res of results) {
        if (res.ok) {
          console.log(chalk.green(`  ✔ ${res.channel}: delivered`));
        } else {
          const detail = res.status ? `status ${res.status}` : res.error ? res.error : "unknown error";
          console.log(chalk.red(`  ✖ ${res.channel}: failed (${detail})`));
        }
      }

      if (hasFailure) {
        process.exit(1);
      }

      console.log(chalk.gray("\nCheck your configured channels for the message."));
    } catch (error) {
      spinner.fail("Failed to send notification");
      throw error;
    }
    return;
  }

  // Scan and notify
  const spinner = ora("Scanning dependencies...").start();

  try {
    const pm = resolvePackageManager(options.cwd).pm;
    const outdated = await getOutdatedPackages(options.cwd, pm);

    const outdatedCount = outdated.length;
    const { vulnerabilityCount, criticalCount } = await auditTotalsForNotify(options.cwd, pm);

    const topPackages = outdated.slice(0, 5).map((p) => ({
      name: p.name,
      current: p.current,
      latest: p.latest,
    }));

    spinner.text = "Sending notification...";

    const payload = createScanNotification(outdatedCount, vulnerabilityCount, criticalCount, topPackages);

    const results = await sendNotification(payload, config);

    const hasFailure = results.some((r) => !r.ok);
    if (hasFailure) {
      spinner.fail("Failed to send notification");
    } else {
      spinner.succeed("Notification sent!");
    }

    for (const res of results) {
      if (res.ok) {
        console.log(chalk.green(`  ✔ ${res.channel}: delivered`));
      } else {
        const detail = res.status ? `status ${res.status}` : res.error ? res.error : "unknown error";
        console.log(chalk.red(`  ✖ ${res.channel}: failed (${detail})`));
      }
    }

    if (hasFailure) {
      process.exit(1);
    }

    const vulnLine =
      vulnerabilityCount > 0 ? `, ${vulnerabilityCount} vulnerabilities (${criticalCount} critical)` : "";
    console.log(chalk.gray(`\nReported ${outdatedCount} outdated package(s)${vulnLine}.`));
  } catch (error) {
    spinner.fail("Failed");
    throw error;
  }
}
