/**
 * Builds the full `upshift` command tree without parsing argv, so tests (and the
 * README flag check in docs.test.ts) can introspect the real commands and options.
 */
import { Command } from "commander";
import { createRequire } from "module";
import { scanCommand } from "./commands/scan.js";
import { explainCommand } from "./commands/explain.js";
import { fixCommand } from "./commands/fix.js";
import { upgradeCommand } from "./commands/upgrade.js";
import { rollbackCommand } from "./commands/rollback.js";
import { auditCommand } from "./commands/audit.js";
import { interactiveCommand } from "./commands/interactive.js";
import { workspacesCommand } from "./commands/workspaces.js";
import { notifyCommand } from "./commands/notify.js";
import { initCommand } from "./commands/init.js";
import { suggestCommand } from "./commands/suggest.js";
import { planCommand } from "./commands/plan.js";
import { radarCommand } from "./commands/radar.js";
import { sbomCommand } from "./commands/sbom.js";
import { badgeCommand } from "./commands/badge.js";
import { licenseCommand } from "./commands/license.js";
import { debtCommand } from "./commands/debt.js";
import { changelogCommand } from "./commands/changelog.js";
import { releaseCommand } from "./commands/release.js";
import { doctorCommand } from "./commands/doctor.js";
import { compareCommand } from "./commands/compare.js";
import { migrateCommand } from "./commands/migrate.js";
import { prDescriptionCommand } from "./commands/pr-description.js";
import { scheduleCommand } from "./commands/schedule.js";
import { supportCommand, tombstoneBillingCommand } from "./commands/support.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

export function createProgram(): Command {
  const program = new Command();

  program
    .name("upshift")
    .description("Test-gated dependency upgrades with byte-exact rollback and optional BYOK/local AI.")
    .version(pkg.version);

  // Core workflow
  program.addCommand(scanCommand());
  program.addCommand(explainCommand());
  program.addCommand(fixCommand());
  program.addCommand(upgradeCommand());
  program.addCommand(rollbackCommand());
  program.addCommand(auditCommand());
  program.addCommand(suggestCommand());
  program.addCommand(planCommand());
  program.addCommand(radarCommand());
  program.addCommand(sbomCommand());
  program.addCommand(badgeCommand());
  program.addCommand(licenseCommand());
  program.addCommand(debtCommand());
  program.addCommand(changelogCommand());
  program.addCommand(compareCommand());
  program.addCommand(releaseCommand());
  program.addCommand(migrateCommand());
  program.addCommand(prDescriptionCommand());
  program.addCommand(scheduleCommand());

  // Interactive & Monorepo
  program.addCommand(interactiveCommand());
  program.addCommand(workspacesCommand());

  // Notifications
  program.addCommand(notifyCommand());

  // Setup & OSS project info
  program.addCommand(initCommand());
  program.addCommand(doctorCommand());
  program.addCommand(supportCommand());

  // Hidden tombstones for removed v0.5.x SaaS billing commands
  for (const name of ["credits", "buy-credits", "subscribe", "status"]) {
    program.addCommand(tombstoneBillingCommand(name), { hidden: true });
  }

  return program;
}
