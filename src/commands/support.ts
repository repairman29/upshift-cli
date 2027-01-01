import { Command } from "commander";
import { writeJson } from "../lib/json-output.js";

export const SUPPORT_URL = "https://github.com/repairman29/upshift-cli#support";
export const REPO_URL = "https://github.com/repairman29/upshift-cli";

export const TOMBSTONE_BILLING_MESSAGE =
  "Upshift is 100% free and Apache-2.0 (BYOK & local AI only). Hosted billing was removed in v0.6.0. Run 'upshift support' for project info.";

export function supportCommand(): Command {
  return new Command("support")
    .description("Show open-source license and optional support info")
    .option("--json", "Output as JSON", false)
    .action((options: { json?: boolean }) => {
      if (options.json) {
        writeJson({
          name: "upshift-cli",
          license: "Apache-2.0",
          free: true,
          repositoryUrl: REPO_URL,
          supportUrl: SUPPORT_URL,
          message:
            "Upshift is free and Apache-2.0. Paying unlocks nothing. If it saved you an afternoon, you can star the repo or support future open-source work: " +
            SUPPORT_URL,
        });
        return;
      }

      process.stdout.write(
        [
          "Upshift is free and Apache-2.0. Paying unlocks nothing.",
          "Every feature runs locally with your own API key or local model.",
          "If it saved you an afternoon, you can star the repo or support future open-source work:",
          SUPPORT_URL,
        ].join("\n") + "\n"
      );
    });
}

export function tombstoneBillingCommand(name: string): Command {
  return new Command(name)
    .description("Removed in v0.6.0 (Upshift is 100% free and Apache-2.0)")
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(() => {
      process.stdout.write(TOMBSTONE_BILLING_MESSAGE + "\n");
    });
}
