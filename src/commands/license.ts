import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import * as fs from "fs";
import * as path from "path";
import { writeJsonError } from "../lib/json-output.js";
import { createPackageResolver } from "../lib/resolved-package.js";
import { baseLicenseId, expressionSatisfies, licenseIdMatches } from "../lib/spdx.js";

/** SPDX license identifiers considered permissive */
const PERMISSIVE = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "Unlicense",
  "0BSD",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "Python-2.0",
]);

/** Permissive but require attribution notices */
const NOTICE_REQUIRED = new Set(["Apache-2.0", "BSD-3-Clause", "BSD-2-Clause"]);

/** Copyleft - require source disclosure if distributed. Base IDs: -only / -or-later are stripped first. */
const COPYLEFT = new Set(["GPL-2.0", "GPL-3.0", "AGPL-3.0", "LGPL-2.1", "LGPL-3.0", "MPL-2.0", "EUPL-1.2", "OSL-3.0"]);

const isCopyleft = (id: string): boolean => COPYLEFT.has(baseLicenseId(id));

/** The license a package.json declares: a string, `{ type }`, or an array of either. */
function licenseText(field: unknown): string {
  if (Array.isArray(field)) return field.map(licenseText).join(" OR ");
  if (field && typeof field === "object") return licenseText((field as { type?: unknown }).type);
  return typeof field === "string" && field.trim() ? field : "UNKNOWN";
}

interface LicenseEntry {
  name: string;
  version: string;
  license: string;
  licenseCategory: "permissive" | "notice-required" | "copyleft" | "unknown" | "custom";
  repository?: string;
}

export function licenseCommand(): Command {
  return new Command("license")
    .description("Scan dependencies for license compliance")
    .option("--cwd <path>", "Project directory", process.cwd())
    .option("--deny <licenses>", "Comma-separated denied SPDX IDs (e.g. GPL-3.0,AGPL-3.0)")
    .option("--allow <licenses>", "Strict allowlist - only permit these SPDX IDs")
    .option("--copyleft", "Flag all copyleft licenses as violations", false)
    .option("--json", "Output as JSON", false)
    .option("--output <file>", "Write JSON report to file")
    .action(async (options) => {
      const spinner = ora("Scanning licenses...").start();

      try {
        const cwd = path.resolve(options.cwd);
        const pkgPath = path.join(cwd, "package.json");

        if (!fs.existsSync(pkgPath)) {
          spinner.fail("No package.json found");
          if (options.json) writeJsonError(`No package.json found in ${cwd}`, "NO_PACKAGE_JSON");
          process.exit(1);
        }

        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        const deps: Record<string, string> = { ...pkg.dependencies };
        const entries: LicenseEntry[] = [];

        const resolvePackage = createPackageResolver(cwd);
        for (const [name, versionRange] of Object.entries(deps)) {
          const { version, manifest, lockedLicense } = resolvePackage(name, String(versionRange));
          const license = licenseText(manifest ? manifest.license : lockedLicense);
          const repo = manifest?.repository as { url?: string } | string | undefined;
          const repository = typeof repo === "string" ? repo : repo?.url;

          const spdx = license
            .trim()
            .replace(/^\(([^()]*)\)$/, "$1")
            .trim();
          let category: LicenseEntry["licenseCategory"];
          if (!spdx || spdx === "UNKNOWN") category = "unknown";
          else if (isCopyleft(spdx)) category = "copyleft";
          else if (NOTICE_REQUIRED.has(spdx)) category = "notice-required";
          else if (PERMISSIVE.has(spdx)) category = "permissive";
          else category = "custom";

          entries.push({ name, version, license: spdx || "UNKNOWN", licenseCategory: category, repository });
        }

        spinner.stop();

        const idSet = (list: string): Set<string> => new Set(list.split(",").map((s) => s.trim()));
        const denySet = idSet(options.deny ?? "");
        const allowSet = options.allow ? idSet(options.allow) : null;

        const isPermitted = (id: string): boolean =>
          !licenseIdMatches(id, denySet) &&
          !(options.copyleft && isCopyleft(id)) &&
          (!allowSet || licenseIdMatches(id, allowSet));
        const violations = entries.filter((e) => !expressionSatisfies(e.license, isPermitted));

        const byCategory = {
          permissive: entries.filter((e) => e.licenseCategory === "permissive").length,
          noticeRequired: entries.filter((e) => e.licenseCategory === "notice-required").length,
          copyleft: entries.filter((e) => e.licenseCategory === "copyleft").length,
          unknown: entries.filter((e) => e.licenseCategory === "unknown").length,
          custom: entries.filter((e) => e.licenseCategory === "custom").length,
        };

        const report = {
          scanned: entries.length,
          violations: violations.length,
          byCategory,
          violationList: violations,
          entries,
        };

        // An unknown license was not checked against --deny or --copyleft, so never call it clean.
        const unknownWarning =
          byCategory.unknown > 0
            ? `⚠ ${byCategory.unknown} package${byCategory.unknown === 1 ? " has" : "s have"} no known license. Install dependencies and re-run to check ${byCategory.unknown === 1 ? "it" : "them"}.`
            : null;

        if (options.output) {
          fs.writeFileSync(options.output, JSON.stringify(report, null, 2), "utf8");
          // In --json mode stdout is reserved for the JSON document.
          const note = chalk.green(`✔ License report written to ${options.output}`);
          if (options.json) console.error(note);
          else console.log(note);
        }

        if (options.json) {
          process.stdout.write(JSON.stringify(report, null, 2) + "\n");
          if (unknownWarning) console.error(chalk.yellow(unknownWarning));
          if (violations.length > 0) process.exit(1);
          return;
        }

        console.log("");
        console.log(chalk.bold("  License Compliance Report"));
        console.log("");
        console.log(`  Scanned: ${entries.length} packages`);
        console.log(`  ${chalk.green(`Permissive:      ${byCategory.permissive}`)}`);
        console.log(`  ${chalk.cyan(`Notice required: ${byCategory.noticeRequired}`)}`);
        console.log(`  ${chalk.yellow(`Copyleft:        ${byCategory.copyleft}`)}`);
        console.log(`  ${chalk.gray(`Unknown:         ${byCategory.unknown}`)}`);
        if (byCategory.custom > 0) console.log(`  Custom/other:    ${byCategory.custom}`);
        console.log("");

        if (unknownWarning) {
          console.log(chalk.yellow(`  ${unknownWarning}`));
          console.log("");
        }

        if (violations.length > 0) {
          console.log(
            chalk.red.bold(`  ✖ ${violations.length} license violation${violations.length !== 1 ? "s" : ""}:`)
          );
          console.log("");
          for (const v of violations) {
            console.log(`  ${chalk.red(v.name)} ${chalk.gray(`v${v.version}`)}  ${chalk.yellow(v.license)}`);
          }
          console.log("");
          process.exit(1);
        }

        const copyleftPkgs = entries.filter((e) => e.licenseCategory === "copyleft");
        if (copyleftPkgs.length > 0 && !options.copyleft) {
          console.log(chalk.yellow("  ⚠ Copyleft (review distribution requirements):"));
          for (const p of copyleftPkgs) {
            console.log(chalk.yellow(`    ${p.name}  ${p.license}`));
          }
          console.log("");
        }

        console.log(
          unknownWarning
            ? chalk.yellow("  No violations among packages with a known license.")
            : chalk.green("  ✔ No license violations found.")
        );
        console.log("");
        console.log(chalk.gray("  CI tip: upshift license --deny GPL-3.0,AGPL-3.0 --copyleft"));
        console.log("");
      } catch (err) {
        spinner.fail("License scan failed");
        if (options.json) writeJsonError(err, "LICENSE_SCAN_FAILED");
        else console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
