import chalk from "chalk";
import type { Ora } from "ora";

/** Final lines of a single-package upgrade. Only a real, green test run may be reported as passed. */
export function reportVerification(spinner: Ora, testsPassed: boolean, unverifiedReason: string): void {
  if (testsPassed) {
    process.stdout.write("Verification: passed\n");
    spinner.succeed("Upgrade complete");
  } else {
    process.stdout.write(chalk.yellow(`Verification: unverified (${unverifiedReason})\n`));
    spinner.warn(`Upgrade complete, but unverified: ${unverifiedReason}`);
  }
}
