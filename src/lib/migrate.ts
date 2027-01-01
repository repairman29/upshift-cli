/**
 * Migration templates: discover and apply template steps (find/replace, package bumps).
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { filterFilesInsideRoot } from "./safe-path.js";

export type MigrationStep = {
  id: string;
  description: string;
  find?: string;
  replace?: string;
  package?: string;
  version?: string;
  note?: string;
};

export type MigrationTemplate = {
  id?: string;
  name: string;
  description: string;
  from: string;
  to: string;
  package: string;
  steps: MigrationStep[];
  links?: string[];
};

const MIGRATIONS_DIR = "migrations";

/**
 * Locate the migration templates shipped with the CLI, given the directory of the running module.
 * The published build bundles everything into `dist/cli.js` (templates at `../migrations`), while
 * source and tests run from `src/lib/` (templates at `../../migrations`).
 */
export function resolveBundledMigrationsDir(moduleDir: string): string | null {
  for (const rel of ["..", path.join("..", "..")]) {
    const dir = path.resolve(moduleDir, rel, MIGRATIONS_DIR);
    if (existsSync(dir)) return dir;
  }
  return null;
}

/**
 * Directories to load templates from, lowest precedence first: the bundled templates, then the
 * project's own `./migrations` (so local templates can add to or override bundled ones by id).
 * A project `migrations/` folder holding unrelated files (e.g. DB migrations) must not hide the
 * bundled templates; non-template JSON is skipped when loading.
 */
function getMigrationsDirs(cwd: string = process.cwd()): string[] {
  const dirs: string[] = [];
  try {
    const bundled = resolveBundledMigrationsDir(path.dirname(fileURLToPath(import.meta.url)));
    if (bundled) dirs.push(bundled);
  } catch {
    // ignore
  }
  const fromCwd = path.resolve(cwd, MIGRATIONS_DIR);
  if (existsSync(fromCwd) && !dirs.includes(fromCwd)) dirs.push(fromCwd);
  return dirs;
}

/** Load a migration template from a JSON file path (custom template). */
export function loadTemplateFromFile(filePath: string, cwd?: string): MigrationTemplate | null {
  const base = cwd ?? process.cwd();
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(base, filePath);
  if (!existsSync(resolved)) return null;
  try {
    const raw = readFileSync(resolved, "utf8");
    const t = JSON.parse(raw) as MigrationTemplate;
    if (!t || typeof t !== "object" || !t.package || !t.steps || !Array.isArray(t.steps)) return null;
    const stem = path.basename(resolved, ".json");
    return { ...t, id: t.id || stem, name: t.name || stem };
  } catch {
    return null;
  }
}

/** List available migration templates (by package name or all). */
export function listTemplates(packageName?: string, cwd: string = process.cwd()): MigrationTemplate[] {
  const byId = new Map<string, MigrationTemplate>();

  for (const dir of getMigrationsDirs(cwd)) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".json")) continue;
      const filePath = path.join(dir, e.name);
      try {
        const raw = readFileSync(filePath, "utf8");
        const t = JSON.parse(raw) as MigrationTemplate;
        if (!t || typeof t !== "object" || !t.package || !t.steps || !Array.isArray(t.steps)) continue;
        if (packageName && t.package !== packageName) continue;
        const stem = path.basename(e.name, ".json");
        byId.set(stem, { ...t, id: stem });
      } catch {
        // skip invalid
      }
    }
  }

  return [...byId.values()];
}

/** Find a template for a package by template id/name or optional version range (e.g. "18.x" -> "19.x"). */
export function findTemplate(
  packageName: string,
  templateIdOrFrom?: string,
  toVersion?: string,
  cwd: string = process.cwd()
): MigrationTemplate | null {
  const all = listTemplates(packageName, cwd);
  if (all.length === 0) return null;

  if (templateIdOrFrom && toVersion) {
    const match = all.find(
      (t) =>
        t.from &&
        t.to &&
        (templateIdOrFrom.startsWith(t.from.replace(".x", "")) || t.from === "*") &&
        (toVersion.startsWith(t.to.replace(".x", "")) || t.to === "*")
    );
    return match ?? all[0] ?? null;
  }

  if (templateIdOrFrom) {
    return all.find((t) => t.id === templateIdOrFrom || t.name === templateIdOrFrom) ?? null;
  }

  return all[0] ?? null;
}

/** Apply a single find/replace step to file contents (or only `<script>` blocks for `.vue` files). */
function applyStepToContent(
  content: string,
  step: MigrationStep,
  isVue = false
): { content: string; changed: boolean; count: number } {
  if (!step.find || step.replace === undefined) return { content, changed: false, count: 0 };
  if (!content.includes(step.find)) return { content, changed: false, count: 0 };

  if (isVue) {
    let totalCount = 0;
    const newContent = content.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_full, open, body, close) => {
      if (!String(body).includes(step.find!)) return `${open}${body}${close}`;
      const parts = String(body).split(step.find!);
      totalCount += parts.length - 1;
      return `${open}${parts.join(step.replace!)}${close}`;
    });
    return { content: newContent, changed: newContent !== content, count: totalCount };
  }

  // Replace all occurrences (split/join is safe for literal strings)
  const parts = content.split(step.find);
  const count = parts.length - 1;
  const newContent = parts.join(step.replace);
  return { content: newContent, changed: newContent !== content, count };
}

/** Collect JS/TS/JSX/TSX/Vue files under dir. */
function collectSourceFiles(dir: string, baseDir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  const entries = readdirSync(dir, { withFileTypes: true });
  const ext = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".vue"];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    // Never follow symlinks: a linked file or directory may point outside the project.
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue;
      results.push(...collectSourceFiles(full, baseDir));
    } else if (e.isFile() && ext.some((x) => e.name.endsWith(x))) {
      results.push(path.relative(baseDir, full));
    }
  }
  return results;
}

export type ApplyTemplateOptions = {
  cwd: string;
  template: MigrationTemplate;
  dryRun: boolean;
};

export type StepResult = {
  stepId: string;
  description: string;
  filesModified: string[];
  occurrences: number;
  skipped: boolean;
};

export type ApplyResult = {
  stepsApplied: number;
  stepsSkipped: number;
  filesModified: string[];
  totalOccurrences: number;
  packageSteps: Array<{ package: string; version?: string }>;
  stepResults: StepResult[];
};

export function applyTemplate(options: ApplyTemplateOptions): ApplyResult {
  const { cwd, template, dryRun } = options;
  const result: ApplyResult = {
    stepsApplied: 0,
    stepsSkipped: 0,
    filesModified: [],
    totalOccurrences: 0,
    packageSteps: [],
    stepResults: [],
  };

  const sourceFiles = filterFilesInsideRoot(cwd, collectSourceFiles(cwd, cwd));

  for (const step of template.steps) {
    if (step.package && step.version) {
      result.packageSteps.push({ package: step.package, version: step.version });
      result.stepsApplied++;
      result.stepResults.push({
        stepId: step.id,
        description: step.description,
        filesModified: [],
        occurrences: 0,
        skipped: false,
      });
      continue;
    }

    if (!step.find || step.replace === undefined) {
      result.stepsSkipped++;
      result.stepResults.push({
        stepId: step.id,
        description: step.description,
        filesModified: [],
        occurrences: 0,
        skipped: true,
      });
      continue;
    }

    const stepFilesModified: string[] = [];
    let stepOccurrences = 0;

    // Apply to ALL files, not just the first match
    for (const rel of sourceFiles) {
      const full = path.join(cwd, rel);
      try {
        const content = readFileSync(full, "utf8");
        const { content: newContent, changed, count } = applyStepToContent(content, step, rel.endsWith(".vue"));
        if (changed) {
          if (!dryRun) {
            writeFileSync(full, newContent, "utf8");
          }
          if (!result.filesModified.includes(rel)) result.filesModified.push(rel);
          stepFilesModified.push(rel);
          stepOccurrences += count;
          result.totalOccurrences += count;
        }
      } catch {
        // skip unreadable files
      }
    }

    if (stepFilesModified.length > 0) {
      result.stepsApplied++;
    } else {
      result.stepsSkipped++;
    }

    result.stepResults.push({
      stepId: step.id,
      description: step.description,
      filesModified: stepFilesModified,
      occurrences: stepOccurrences,
      skipped: stepFilesModified.length === 0,
    });
  }

  return result;
}
