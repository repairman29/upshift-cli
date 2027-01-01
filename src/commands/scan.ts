import { Command } from "commander";
import { runScan } from "../lib/scan.js";
import { collectExclude } from "../lib/exclude.js";
import { writeJsonError } from "../lib/json-output.js";
import { validateOrExit, fsPathSchema, webhookUrlSchema } from "../lib/validate.js";
// Applies NO_COLOR to the shared chalk instance for every command (scan is loaded first by cli.ts).
import "../lib/color.js";

export function scanCommand(): Command {
  const command = new Command("scan");
  command
    .description("Scan dependencies for updates and vulnerabilities")
    .option("--json", "Output results as JSON", false)
    .option("--licenses", "Include license for each direct dependency (npm, Python)", false)
    .option("--report <path>", "Write JSON report to file")
    .option(
      "--upload",
      "Upload report to a self-hosted webhook (requires --report, UPSHIFT_RADAR_TOKEN, UPSHIFT_RADAR_UPLOAD_URL)",
      false
    )
    .option("--cwd <path>", "Project directory to scan", process.cwd())
    .option(
      "--exclude <pattern>",
      "Leave packages out of the results (name or glob like @types/*; repeatable or comma-separated)",
      collectExclude,
      []
    )
    .addHelpText(
      "after",
      `
Excluding packages:
  Patterns are names or globs ("*" also matches "/"). They add to .upshiftrc.json
  "exclude" / "ignore" (both apply to scan, plan and batch upgrade) and "scan": { "exclude": [...] }
  (scan only). In a workspace package, the workspace root's .upshiftrc.json applies unless the package has its own.

Examples:
  upshift scan                                          # outdated packages + vulnerabilities
  upshift scan --json                                   # machine-readable (excluded packages under "excluded")
  upshift scan --exclude "@types/*" --exclude eslint,typescript
  upshift scan --cwd packages/web                       # one workspace; versions come from the root lockfile`
    )
    .action(async (options) => {
      validateOrExit(fsPathSchema, options.cwd);
      if (options.report) validateOrExit(fsPathSchema, options.report);

      const uploadUrl = options.upload ? process.env.UPSHIFT_RADAR_UPLOAD_URL : undefined;
      const uploadToken = options.upload ? process.env.UPSHIFT_RADAR_TOKEN : undefined;
      if (options.upload) {
        if (!options.report) {
          console.error("Error: --upload requires --report <path>");
          process.exit(1);
        }
        if (!uploadToken || !uploadUrl) {
          console.error("Error: --upload requires env UPSHIFT_RADAR_TOKEN and UPSHIFT_RADAR_UPLOAD_URL");
          process.exit(1);
        }
        validateOrExit(webhookUrlSchema, uploadUrl);
      }
      try {
        await runScan({
          cwd: options.cwd,
          json: options.json,
          licenses: options.licenses ?? false,
          report: options.report,
          uploadUrl,
          uploadToken,
          exclude: options.exclude,
        });
      } catch (error) {
        // Report the failure cleanly (no stack trace); --json keeps its one-document-on-stdout contract.
        if (options.json) writeJsonError(error, "SCAN_FAILED");
        else console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });

  return command;
}
