/**
 * Migration-template helpers that sit on top of the literal find/replace engine in migrate.ts:
 *
 *  - AST steps: a step may carry an `astTransform` (see codemod.ts) instead of `find`/`replace`.
 *    Literal replacement cannot reorder call arguments or add imports, so e.g. React's
 *    `ReactDOM.render(el, container)` → `createRoot(container).render(el)` needs the AST path.
 *  - Manual steps: a step with only a `note` (no find/replace, no package/version) is guidance
 *    the user must act on (e.g. `ng update`), not a "no match found".
 *  - Package bump commands: `upshift upgrade --to` only accepts exact versions or dist-tags, so a
 *    template range such as `^19.0.0` must never be printed as a runnable command.
 */

import { existsSync, readdirSync } from "fs";
import path from "path";
import { applyASTTransform, canHandleWithAST, type ASTTransform } from "./codemod.js";
import { versionSchema, packageNameSchema } from "./validate.js";
import type { ApplyResult, MigrationStep, MigrationTemplate } from "./migrate.js";

export type TemplateStep = MigrationStep & { astTransform?: ASTTransform };

export type StepKind = "package" | "find-replace" | "ast" | "manual" | "invalid";

/** Classify a template step by which fields it carries. find/replace wins over astTransform (engine order). */
export function stepKind(step: TemplateStep): StepKind {
  if (step.package && step.version) return "package";
  if (step.find !== undefined && step.replace !== undefined) return "find-replace";
  if (step.astTransform) return "ast";
  if (step.note) return "manual";
  return "invalid";
}

/** True when a step is an AST-only step this CLI can run. */
export function isRunnableAstStep(step: TemplateStep): boolean {
  return stepKind(step) === "ast" && canHandleWithAST(step.astTransform!);
}

/**
 * Classify a migration template by what it actually automates:
 * - `"codemod"` when at least one step modifies source code (`find-replace` or `ast`)
 * - `"guide"` when steps are manual checklist notes and/or package-version bumps only
 */
export function templateKind(template: MigrationTemplate): "codemod" | "guide" {
  const hasCodeStep = (template.steps as TemplateStep[]).some((s) => {
    const kind = stepKind(s);
    return kind === "find-replace" || kind === "ast";
  });
  return hasCodeStep ? "codemod" : "guide";
}

/**
 * Build the `upshift upgrade` command for a package step, or explain why it can't be run as-is.
 * Returns `{ command }` when valid, `{ error }` when the version would be rejected by `--to`.
 */
export function packageBumpCommand(pkg: string, version?: string): { command: string } | { error: string } {
  if (!packageNameSchema.safeParse(pkg).success) {
    return { error: `invalid package name "${pkg}"` };
  }
  if (version === undefined) return { command: `upshift upgrade ${pkg}` };
  if (!versionSchema.safeParse(version).success) {
    return {
      error: `template version "${version}" is not an exact version; run \`upshift upgrade ${pkg} --to <exact version>\``,
    };
  }
  return { command: `upshift upgrade ${pkg} --to ${version}` };
}

const SOURCE_EXT = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);

/** Same file set the literal engine scans (JS/TS family, skipping node_modules/.git/dist). */
export function collectMigrationSourceFiles(dir: string, baseDir: string = dir): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      results.push(...collectMigrationSourceFiles(full, baseDir));
    } else if (e.isFile() && SOURCE_EXT.some((x) => e.name.endsWith(x))) {
      results.push(path.relative(baseDir, full));
    }
  }
  return results;
}

/**
 * Run the template's AST-only steps and fold their results into the literal engine's ApplyResult.
 * Steps the literal engine marked as skipped (no find/replace) are re-scored here.
 */
export async function applyTemplateAstSteps(
  result: ApplyResult,
  template: MigrationTemplate,
  cwd: string,
  dryRun: boolean
): Promise<ApplyResult> {
  const steps = template.steps as TemplateStep[];
  const astSteps = steps.filter(isRunnableAstStep);
  if (astSteps.length === 0) return result;

  const files = collectMigrationSourceFiles(cwd);

  for (const step of astSteps) {
    const fileResults = await applyASTTransform(files, step.astTransform!, dryRun, cwd);
    const changed = fileResults.filter((r) => r.changed);
    const sr = result.stepResults.find((s) => s.stepId === step.id && s.skipped);
    if (!sr || changed.length === 0) continue;

    const rels = changed.map((r) => path.relative(cwd, r.file));
    const count = changed.reduce((n, r) => n + r.fixes.length, 0);
    sr.filesModified = rels;
    sr.occurrences = count;
    sr.skipped = false;
    result.stepsSkipped--;
    result.stepsApplied++;
    result.totalOccurrences += count;
    for (const rel of rels) if (!result.filesModified.includes(rel)) result.filesModified.push(rel);
  }

  return result;
}
