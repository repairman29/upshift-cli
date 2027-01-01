import { Command } from "commander";
import { runAudit } from "../lib/audit.js";
import { writeJsonError } from "../lib/json-output.js";

export function auditCommand(): Command {
  return new Command("audit")
    .description("Security audit with AI-powered remediation")
    .option("--ai", "Get AI-powered remediation plan (free with your own key or local model)")
    .option("--provider <name>", "AI provider override: openai | anthropic | gemini | ollama | custom")
    .option("--model <id>", "AI model override")
    .option("--fix", "Auto-fix vulnerabilities where possible")
    .option("--json", "Output results as JSON")
    .option("--cwd <path>", "Project directory", process.cwd())
    .action(async (options) => {
      try {
        await runAudit({
          cwd: options.cwd,
          json: options.json,
          ai: options.ai,
          fix: options.fix,
          provider: options.provider,
          model: options.model,
        });
      } catch (error) {
        // --json: the failure is the one JSON document on stdout ({ error: { code, message } }).
        if (options.json) writeJsonError(error, "AUDIT_FAILED");
        else console.error(`Error: ${error instanceof Error ? error.message : "Unknown error"}`);
        process.exit(1);
      }
    });
}
