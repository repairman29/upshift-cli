import { Command } from "commander";
import { runFix } from "../lib/fix.js";
import { writeJsonError } from "../lib/json-output.js";
import { fsPathSchema, validateOrExit, packageNameSchema, versionSchema } from "../lib/validate.js";

export function fixCommand(): Command {
  return new Command("fix")
    .description("AI-powered code fixes for breaking changes (free with your own key or local model)")
    .argument("<package>", "Package name to fix code for")
    .option("--from <version>", "Current version (auto-detected from package.json)")
    .option("--to <version>", "Target version (defaults to latest)")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--provider <name>", "AI provider override: openai | anthropic | gemini | ollama | custom")
    .option("--model <id>", "AI model override")
    .option(
      "--send-code",
      "Include redacted local import/call-site snippets in cloud BYOK prompts (auto-enabled for local models)",
      false
    )
    .option("--error-file <path>", "Include redacted compiler or test error output from a file in the AI prompt")
    .option("--verify", "Capture failing test/typecheck stderr before asking AI and run tests after applying", false)
    .option(
      "--rollback-on-fail",
      "Restore modified source files byte-for-byte and exit 1 if project tests fail after applying fixes",
      false
    )
    .option("--dry-run", "Show changes and a unified diff (for PR review) without applying")
    .option("-y, --yes", "Apply fixes without confirmation")
    .option("-f, --force", "Allow overwriting files with uncommitted git changes")
    .option("--json", "Output results as JSON")
    .action(async (packageName: string, options) => {
      validateOrExit(packageNameSchema, packageName);
      validateOrExit(fsPathSchema, options.cwd);
      if (options.from) validateOrExit(versionSchema, options.from);
      if (options.to) validateOrExit(versionSchema, options.to);
      if (options.errorFile) validateOrExit(fsPathSchema, options.errorFile);

      try {
        await runFix({
          cwd: options.cwd,
          packageName,
          fromVersion: options.from,
          toVersion: options.to,
          dryRun: options.dryRun,
          yes: options.yes,
          force: options.force,
          json: options.json,
          provider: options.provider,
          model: options.model,
          sendCode: options.sendCode,
          errorFile: options.errorFile,
          verify: options.verify,
          rollbackOnFail: options.rollbackOnFail,
        });
      } catch (error) {
        // --json: the failure is the one JSON document on stdout ({ error: { code, message } }).
        if (options.json) writeJsonError(error, "FIX_FAILED");
        else console.error(`Error: ${error instanceof Error ? error.message : "Unknown error"}`);
        process.exit(1);
      }
    });
}
