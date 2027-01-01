import { Command } from "commander";
import { runSuggest } from "../lib/suggest.js";
import { collectExclude } from "../lib/exclude.js";

/** Validate --limit; a non-numeric or non-positive value used to be silently replaced or mis-sliced. */
export function parseSuggestLimit(value: unknown): number {
  const raw = String(value ?? "5").trim();
  const limit = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`Invalid --limit ${JSON.stringify(value)}. Expected a positive integer.`);
  }
  return limit;
}

export function suggestCommand(): Command {
  return new Command("suggest")
    .description("Proactive upgrade suggestions (low risk, high value)")
    .option("--json", "Output as JSON", false)
    .option("--limit <n>", "Max suggestions to show", "5")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option(
      "--exclude <pattern>",
      "Leave packages out of the suggestions (name or glob like @typescript-eslint/*; repeatable or comma-separated)",
      collectExclude,
      []
    )
    .addHelpText(
      "after",
      `
Patterns from --exclude add to .upshiftrc.json "exclude" / "ignore" (names or globs; "*" also matches "/").

Network: telemetry and remote confidence queries are off by default. Only when both UPSHIFT_TELEMETRY=1
(or "telemetry": true in .upshiftrc.json) and UPSHIFT_API_URL are set does non-JSON output query
UPSHIFT_API_URL/api/confidence. Details: docs/PRIVACY_AND_TELEMETRY.md.

Examples:
  upshift suggest                                       # the 5 safest upgrades
  upshift suggest --limit 10 --json
  upshift suggest --exclude typescript --exclude "@typescript-eslint/*"`
    )
    .action(async (options) => {
      try {
        const limit = parseSuggestLimit(options.limit);
        await runSuggest({ cwd: options.cwd, json: options.json, limit, exclude: options.exclude });
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });
}
