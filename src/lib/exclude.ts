/**
 * Package exclusion for `upgrade` (batch modes), `plan` and `scan`.
 *
 * Patterns come from `--exclude <pattern>` (repeatable, comma-separated) and from the config file:
 * top-level `exclude` and `ignore` (aliases), plus `scan.exclude` for scan only. A pattern is an
 * exact package name or a glob: `*` matches any run of characters (including `/`, so
 * `@typescript-eslint/*` and `*eslint*` both work) and `?` matches one character.
 */
import { existsSync } from "fs";
import path from "path";
import { CONFIG_FILES, loadConfig, matchPackagePattern, type UpshiftConfig } from "./config.js";
import { findWorkspaceRoot } from "./monorepo.js";

export type ExcludeScope = "upgrade" | "plan" | "scan";

export type ExcludedPackage = {
  name: string;
  /** The first pattern that matched. */
  pattern: string;
};

/** Split repeatable / comma-separated `--exclude` values into individual patterns. */
export function parseExcludeOption(values: string | string[] | undefined): string[] {
  const list = values === undefined ? [] : Array.isArray(values) ? values : [values];
  return list
    .flatMap((v) => String(v).split(","))
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Commander collector for a repeatable `--exclude` option. */
export function collectExclude(value: string, previous: string[] = []): string[] {
  return [...previous, ...parseExcludeOption(value)];
}

/** The first pattern in `patterns` that matches `name`, or null. */
export function matchExclude(name: string, patterns: readonly string[]): string | null {
  return matchPackagePattern(name, patterns);
}

/** Config-file patterns for a command: `exclude` + `ignore`, and `scan.exclude` for scan. */
export function configExcludePatterns(config: UpshiftConfig, scope: ExcludeScope): string[] {
  const patterns = [...(config.exclude ?? []), ...(config.ignore ?? [])];
  if (scope === "scan") patterns.push(...(config.scan?.exclude ?? []));
  return [...new Set(patterns.map((p) => p.trim()).filter(Boolean))];
}

/**
 * The directory whose config file holds exclusions for `cwd`: `cwd` itself if it has a config file,
 * else, for a workspace package, the workspace root (so one root `.upshiftrc.json` covers
 * `upshift scan --cwd packages/web`). A package's own config file wins over the root's.
 */
export function excludeConfigDir(cwd: string): string {
  const hasConfig = (dir: string) => CONFIG_FILES.some((f) => existsSync(path.join(dir, f)));
  if (hasConfig(cwd)) return cwd;
  let root: string | null = null;
  try {
    root = findWorkspaceRoot(cwd)?.root ?? null;
  } catch {
    root = null;
  }
  return root && path.resolve(root) !== path.resolve(cwd) && hasConfig(root) ? root : cwd;
}

/** Every pattern that applies to `scope` in `cwd`: the config file's, then the CLI's. */
export function resolveExcludePatterns(cwd: string, scope: ExcludeScope, cliPatterns: string[] = []): string[] {
  return [...new Set([...configExcludePatterns(loadConfig(excludeConfigDir(cwd)), scope), ...cliPatterns])];
}

/** Split entries into those to keep and those excluded (with the pattern that excluded each). */
export function partitionExcluded<T extends { name: string }>(
  entries: T[],
  patterns: readonly string[]
): { kept: T[]; excluded: ExcludedPackage[] } {
  if (patterns.length === 0) return { kept: entries, excluded: [] };
  const kept: T[] = [];
  const excluded: ExcludedPackage[] = [];
  for (const entry of entries) {
    const pattern = matchExclude(entry.name, patterns);
    if (pattern) excluded.push({ name: entry.name, pattern });
    else kept.push(entry);
  }
  return { kept, excluded };
}

/** "Skipped 2 excluded packages: typescript (typescript), @typescript-eslint/parser (@typescript-eslint/*)" */
export function formatExcluded(excluded: ExcludedPackage[]): string {
  const list = excluded.map((e) => (e.pattern === e.name ? e.name : `${e.name} (${e.pattern})`)).join(", ");
  return `Skipped ${excluded.length} excluded package${excluded.length === 1 ? "" : "s"}: ${list}`;
}
