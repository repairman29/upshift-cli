import type { Command } from "commander";

/**
 * Parse argv and run the matched command, awaiting async actions.
 *
 * `program.parse()` does not await async action handlers, so a rejection escapes as an
 * unhandled promise rejection (stack trace + exit 1). This awaits the action and reports
 * any error as a single line on stderr, leaving stdout untouched so `--json` stays parseable.
 *
 * Kept free of runtime imports so it can be loaded in isolation (see run-cli.test.ts).
 */
export function runCli(program: Command, argv: readonly string[] = process.argv): Promise<void> {
  return program
    .parseAsync(argv)
    .then(() => undefined)
    .catch((err: unknown) => {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
