import { Command } from "commander";
import { runPlan } from "../lib/plan.js";
import { collectExclude } from "../lib/exclude.js";

const PLAN_MODES = ["all", "minor", "patch"] as const;
type PlanMode = (typeof PLAN_MODES)[number];

/** Validate --mode; an unknown value used to silently widen to "all". */
export function parsePlanMode(value: unknown): PlanMode {
  const mode = value ?? "all";
  if (typeof mode === "string" && (PLAN_MODES as readonly string[]).includes(mode)) return mode as PlanMode;
  throw new Error(`Invalid --mode ${JSON.stringify(mode)}. Expected one of: ${PLAN_MODES.join(", ")}.`);
}

export function planCommand(): Command {
  return new Command("plan")
    .description("Multi-step upgrade plan ordered safest-first by bump tier and risk")
    .option("--json", "Output as JSON", false)
    .option("--mode <mode>", "all | minor | patch", "all")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option(
      "--exclude <pattern>",
      "Leave packages out of the plan (name or glob like @typescript-eslint/*; repeatable or comma-separated)",
      collectExclude,
      []
    )
    .addHelpText(
      "after",
      `
Patterns from --exclude add to .upshiftrc.json "exclude" / "ignore" (names or globs; "*" also matches "/").

--json prints { packageManager, mode, steps: [{ order, name, current, target, upgradeType, risk, reason }] }
(+ "excluded" when packages were left out; + "auditStatus" and "auditError" when the vulnerability audit
did not finish). With nothing outdated it is { steps: [], message }.
On failure: exit 1, the error on stderr, nothing on stdout. Full contract: README "upshift plan --json output".

Examples:
  upshift plan                                          # every outdated package, in upgrade order
  upshift plan --mode minor --json
  upshift plan --exclude typescript --exclude "@typescript-eslint/*"`
    )
    .action(async (options) => {
      try {
        const mode = parsePlanMode(options.mode);
        await runPlan({ cwd: options.cwd, json: options.json, mode, exclude: options.exclude });
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });
}
