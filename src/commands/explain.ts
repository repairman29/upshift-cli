import { Command } from "commander";
import { runExplain } from "../lib/explain.js";
import { writeJsonError } from "../lib/json-output.js";

export function explainCommand(): Command {
  const command = new Command("explain");
  command
    .description("Explain breaking changes for a dependency")
    .argument("<package>", "Package name to explain")
    .option("--json", "Output as JSON")
    .option("--risk", "Show risk assessment (low/medium/high)")
    .option("--changelog", "Fetch and show changelog from GitHub")
    .option("--ai", "Use AI for deep analysis (free with your own key or local model)")
    .option("--provider <name>", "AI provider override: openai | anthropic | gemini | ollama | custom")
    .option("--model <id>", "AI model override")
    .option("--from <version>", "Current version")
    .option("--to <version>", "Target version")
    .option("--cwd <path>", "Project directory", process.cwd())
    .action(async (pkg, options) => {
      try {
        await runExplain({
          cwd: options.cwd,
          packageName: pkg,
          fromVersion: options.from,
          toVersion: options.to,
          json: options.json,
          risk: options.risk,
          changelog: options.changelog,
          ai: options.ai,
          provider: options.provider,
          model: options.model,
        });
      } catch (error) {
        if (options.json) writeJsonError(error, "EXPLAIN_FAILED");
        else console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    });

  return command;
}
