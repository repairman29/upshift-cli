import { Command } from "commander";
import { runFix } from "../lib/fix.js";
import { writeJsonError } from "../lib/json-output.js";
import { validateOrExit, packageNameSchema, versionSchema } from "../lib/validate.js";

export function fixCommand(): Command {
  return new Command("fix")
    .description(
      "AI-powered code fixes for breaking changes (free with your own key/local model; 3 credits on Hosted AI)"
    )
    .argument("<package>", "Package name to fix code for")
    .option("--from <version>", "Current version (auto-detected from package.json)")
    .option("--to <version>", "Target version (defaults to latest)")
    .option("--dry-run", "Show changes and a unified diff (for PR review) without applying")
    .option("-y, --yes", "Apply fixes without confirmation")
    .option("--json", "Output results as JSON")
    .action(async (packageName: string, options) => {
      validateOrExit(packageNameSchema, packageName);
      if (options.from) validateOrExit(versionSchema, options.from);
      if (options.to) validateOrExit(versionSchema, options.to);

      try {
        await runFix({
          cwd: process.cwd(),
          packageName,
          fromVersion: options.from,
          toVersion: options.to,
          dryRun: options.dryRun,
          yes: options.yes,
          json: options.json,
        });
      } catch (error) {
        // --json: the failure is the one JSON document on stdout ({ error: { code, message } }).
        if (options.json) writeJsonError(error, "FIX_FAILED");
        else console.error(`Error: ${error instanceof Error ? error.message : "Unknown error"}`);
        process.exit(1);
      }
    });
}
