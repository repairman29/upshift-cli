import { Command } from "commander";
import { runSuggest } from "../lib/suggest.js";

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
    .description("Proactive upgrade suggestions (low risk, high value). Opt-in, no telemetry.")
    .option("--json", "Output as JSON", false)
    .option("--limit <n>", "Max suggestions to show", "5")
    .option("--cwd <path>", "Project directory", process.cwd())
    .action(async (options) => {
      try {
        const limit = parseSuggestLimit(options.limit);
        await runSuggest({ cwd: options.cwd, json: options.json, limit });
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });
}
