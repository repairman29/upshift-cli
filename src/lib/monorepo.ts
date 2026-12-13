import { existsSync, readFileSync, statSync } from "fs";
import path from "path";
import { glob } from "glob";

export type MonorepoType =
  "npm-workspaces" | "yarn-workspaces" | "pnpm-workspaces" | "bun-workspaces" | "lerna" | "turborepo" | "nx" | "none";

export type WorkspaceInfo = {
  name: string;
  path: string;
  packageJson: {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
};

export type MonorepoInfo = {
  type: MonorepoType;
  root: string;
  workspaces: WorkspaceInfo[];
  /** Workspace directories that matched a pattern but whose package.json could not be read. */
  invalidWorkspaces?: Array<{ path: string; reason: string }>;
};

/** Thrown when a monorepo config file (package.json, lerna.json, pnpm-workspace.yaml) is unreadable. */
export class MonorepoConfigError extends Error {
  readonly code = "INVALID_MONOREPO_CONFIG";
  constructor(
    readonly file: string,
    detail: string
  ) {
    super(`Could not read ${file}: ${detail}. Fix the file (or run from a different --cwd) and try again.`);
    this.name = "MonorepoConfigError";
  }
}

function readJsonFile<T>(file: string): T {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new MonorepoConfigError(file, err instanceof Error ? err.message : String(err));
  }
  try {
    // Tolerate a UTF-8 BOM, which some Windows editors add.
    return JSON.parse(raw.replace(/^﻿/, "")) as T;
  } catch (err) {
    throw new MonorepoConfigError(file, `invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
}

type RootPackageJson = {
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
};

export function detectMonorepo(cwd: string): MonorepoInfo {
  const type = detectMonorepoType(cwd);

  if (type === "none") {
    return { type: "none", root: cwd, workspaces: [] };
  }

  const { workspaces, invalid } = getWorkspaces(cwd, type);

  const info: MonorepoInfo = { type, root: cwd, workspaces };
  if (invalid.length > 0) info.invalidWorkspaces = invalid;
  return info;
}

function readRootPackageJson(cwd: string): RootPackageJson | null {
  const packageJsonPath = path.join(cwd, "package.json");
  if (!existsSync(packageJsonPath)) return null;
  return readJsonFile<RootPackageJson>(packageJsonPath);
}

function detectMonorepoType(cwd: string): MonorepoType {
  // Config files take precedence over package.json "workspaces".
  if (existsSync(path.join(cwd, "pnpm-workspace.yaml"))) return "pnpm-workspaces";
  if (existsSync(path.join(cwd, "lerna.json"))) return "lerna";
  if (existsSync(path.join(cwd, "turbo.json"))) return "turborepo";
  if (existsSync(path.join(cwd, "nx.json"))) return "nx";

  const pkg = readRootPackageJson(cwd);
  if (pkg && getNpmWorkspacePatternsFrom(pkg).length > 0) {
    const pmField = typeof pkg.packageManager === "string" ? pkg.packageManager : "";
    if (
      existsSync(path.join(cwd, "yarn.lock")) ||
      existsSync(path.join(cwd, ".yarnrc.yml")) ||
      pmField.startsWith("yarn@")
    ) {
      return "yarn-workspaces";
    }
    if (
      existsSync(path.join(cwd, "bun.lock")) ||
      existsSync(path.join(cwd, "bun.lockb")) ||
      existsSync(path.join(cwd, "bunfig.toml")) ||
      pmField.startsWith("bun@")
    ) {
      return "bun-workspaces";
    }
    return "npm-workspaces";
  }

  return "none";
}

function getWorkspacePatterns(cwd: string, type: MonorepoType): string[] {
  if (type === "pnpm-workspaces") return getPnpmWorkspacePatterns(cwd);
  if (type === "npm-workspaces" || type === "yarn-workspaces" || type === "bun-workspaces") {
    return getNpmWorkspacePatterns(cwd);
  }
  if (type === "lerna") {
    const lerna = getLernaWorkspacePatterns(cwd);
    if (lerna) return lerna;
    // Lerna v7+ defers to the package manager's workspaces when "packages" is unset.
    const npm = getNpmWorkspacePatterns(cwd);
    if (npm.length > 0) return npm;
    const pnpm = getPnpmWorkspacePatterns(cwd);
    return pnpm.length > 0 ? pnpm : ["packages/*"];
  }
  if (type === "turborepo" || type === "nx") {
    // Turborepo and Nx use npm/yarn/pnpm workspaces under the hood.
    const npm = getNpmWorkspacePatterns(cwd);
    return npm.length > 0 ? npm : getPnpmWorkspacePatterns(cwd);
  }
  return [];
}

/** Normalise a workspace pattern: posix separators, no leading "./", no trailing "/". */
function normalisePattern(pattern: string): string {
  return pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}

/**
 * Expand workspace patterns into workspace directories (relative to cwd, posix, sorted, unique).
 * Supports globs (`*`, `**`, `?`, `{a,b}`), literal paths and `!negated` exclusions as used by
 * npm, yarn and pnpm. Only directories that contain a package.json are returned; node_modules
 * and the root itself are never treated as a workspace.
 */
export function expandWorkspacePatterns(cwd: string, patterns: string[]): string[] {
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const negated = raw.trim().startsWith("!");
    const p = normalisePattern(negated ? raw.trim().slice(1) : raw);
    if (!p) continue;
    (negated ? excludes : includes).push(p);
  }
  if (includes.length === 0) return [];

  const dirs = new Set<string>();
  for (const pattern of includes) {
    if (pattern === ".") continue;
    const matches = glob.sync(`${pattern}/package.json`, {
      cwd,
      posix: true,
      dot: false,
      ignore: ["**/node_modules/**", ...excludes.map((e) => `${e}/package.json`)],
    });
    for (const match of matches) {
      const dir = path.posix.dirname(match.replace(/\\/g, "/"));
      if (dir && dir !== ".") dirs.add(dir);
    }
  }

  return [...dirs].sort();
}

function getWorkspaces(
  cwd: string,
  type: MonorepoType
): { workspaces: WorkspaceInfo[]; invalid: Array<{ path: string; reason: string }> } {
  const patterns = getWorkspacePatterns(cwd, type);
  const workspaces: WorkspaceInfo[] = [];
  const invalid: Array<{ path: string; reason: string }> = [];

  for (const dir of expandWorkspacePatterns(cwd, patterns)) {
    const fullPath = path.join(cwd, dir);
    const pkgPath = path.join(fullPath, "package.json");
    try {
      const pkg = readJsonFile<WorkspaceInfo["packageJson"]>(pkgPath);
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
        invalid.push({ path: fullPath, reason: "package.json is not an object" });
        continue;
      }
      workspaces.push({
        name: typeof pkg.name === "string" && pkg.name ? pkg.name : dir,
        path: fullPath,
        packageJson: pkg,
      });
    } catch (err) {
      invalid.push({ path: fullPath, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { workspaces, invalid };
}

/**
 * Parse the `packages:` list from pnpm-workspace.yaml without a YAML dependency.
 * Handles block lists, inline flow lists (`packages: ['a/*', "b"]`), comments, quotes and CRLF.
 */
export function parsePnpmWorkspaceYaml(raw: string): string[] {
  const lines = raw.replace(/^﻿/, "").split(/\r?\n/);
  const patterns: string[] = [];

  const stripComment = (s: string): string => {
    // Remove a trailing "# comment" that is not inside quotes.
    let quote: string | null = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
        return s.slice(0, i);
      }
    }
    return s;
  };
  const unquote = (s: string, line: number): string => {
    const t = s.trim();
    if (t.length >= 2 && (t[0] === "'" || t[0] === '"') && t[t.length - 1] === t[0]) return t.slice(1, -1);
    // A half-quoted pattern (`- "packages/*`) used to become the literal glob `"packages/*`, which
    // matches nothing: the workspace silently had no packages. pnpm itself refuses such a file.
    if (t[0] === "'" || t[0] === '"' || /^[^'"]*['"]$/.test(t)) {
      throw new Error(`invalid YAML on line ${line + 1}: unterminated quoted string ${t}`);
    }
    return t;
  };

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = stripComment(lines[i]).match(/^packages\s*:\s*(.*)$/);
    if (!keyMatch) continue;

    const rest = keyMatch[1].trim();
    if (rest.startsWith("[")) {
      // Flow sequence, possibly spanning several lines.
      const start = i;
      let flow = rest;
      while (!flow.includes("]") && i + 1 < lines.length) flow += " " + stripComment(lines[++i]).trim();
      if (!flow.includes("]")) throw new Error(`invalid YAML on line ${start + 1}: unterminated [ list for packages`);
      const inner = flow.slice(1, flow.indexOf("]"));
      for (const part of inner.split(",")) {
        const v = unquote(part, start);
        if (v) patterns.push(v);
      }
      break;
    }
    if (rest) {
      throw new Error(`invalid YAML on line ${i + 1}: "packages" must be a list of globs, got ${JSON.stringify(rest)}`);
    }

    // Block sequence: consume "- item" lines (blank and comment-only lines allowed) until dedent.
    for (let j = i + 1; j < lines.length; j++) {
      const line = stripComment(lines[j]);
      if (!line.trim()) continue;
      const item = line.match(/^\s*-\s*(.*)$/);
      if (!item) break;
      const v = unquote(item[1], j);
      if (v) patterns.push(v);
    }
    break;
  }

  return patterns;
}

function getPnpmWorkspacePatterns(cwd: string): string[] {
  const configPath = path.join(cwd, "pnpm-workspace.yaml");
  if (!existsSync(configPath)) return [];
  try {
    return parsePnpmWorkspaceYaml(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new MonorepoConfigError(configPath, err instanceof Error ? err.message : String(err));
  }
}

/** Returns null when lerna.json does not list packages (so callers can fall back to workspaces). */
function getLernaWorkspacePatterns(cwd: string): string[] | null {
  const configPath = path.join(cwd, "lerna.json");
  if (!existsSync(configPath)) return null;
  const config = readJsonFile<{ packages?: unknown }>(configPath);
  if (Array.isArray(config?.packages) && config.packages.length > 0) {
    return config.packages.filter((p): p is string => typeof p === "string");
  }
  return null;
}

function getNpmWorkspacePatternsFrom(pkg: RootPackageJson): string[] {
  const ws = pkg.workspaces;
  if (!ws) return [];
  const list = Array.isArray(ws) ? ws : Array.isArray(ws.packages) ? ws.packages : [];
  return list.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

function getNpmWorkspacePatterns(cwd: string): string[] {
  const pkg = readRootPackageJson(cwd);
  return pkg ? getNpmWorkspacePatternsFrom(pkg) : [];
}

/**
 * Walk up from `startDir` to find the monorepo root that owns it.
 * Returns null when `startDir` is not inside a workspace (or is a standalone package).
 * Ancestors with unreadable config files are skipped rather than failing the lookup.
 */
export function findWorkspaceRoot(startDir: string): MonorepoInfo | null {
  const start = path.resolve(startDir);
  let dir = start;
  for (let depth = 0; depth < 64; depth++) {
    try {
      const info = detectMonorepo(dir);
      if (info.type !== "none") {
        if (dir === start) return info;
        const owns = info.workspaces.some((ws) => path.resolve(ws.path) === start);
        if (owns) return info;
      }
    } catch {
      // Unreadable config in an ancestor: keep walking.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const LOCKFILES = [
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
] as const;
export type LockfileName = (typeof LOCKFILES)[number];

/**
 * Locate the directory whose lockfile governs installs in `cwd`.
 * In a workspace package the lockfile lives at the workspace root, not next to the package.json.
 */
export function findLockfileRoot(cwd: string): { dir: string; lockfile: LockfileName | null } {
  const has = (dir: string): LockfileName | null => {
    for (const lf of LOCKFILES) {
      const p = path.join(dir, lf);
      try {
        if (existsSync(p) && statSync(p).isFile()) return lf;
      } catch {
        // ignore
      }
    }
    return null;
  };

  const local = has(cwd);
  if (local) return { dir: cwd, lockfile: local };

  const root = findWorkspaceRoot(cwd);
  if (root && path.resolve(root.root) !== path.resolve(cwd)) {
    const rootLock = has(root.root);
    if (rootLock) return { dir: root.root, lockfile: rootLock };
  }
  return { dir: cwd, lockfile: null };
}

export type SharedDependency = {
  /** Unique version specs joined with ", " (kept for backwards-compatible output). */
  version: string;
  /** Unique version specs, in first-seen order. */
  versions: string[];
  workspaces: string[];
  /** True when workspaces disagree on the spec (ignoring `workspace:` protocol links). */
  hasConflict: boolean;
};

export function getAllDependencies(monorepo: MonorepoInfo): Map<string, SharedDependency> {
  const deps = new Map<string, SharedDependency>();

  for (const workspace of monorepo.workspaces) {
    const allDeps = {
      ...workspace.packageJson.dependencies,
      ...workspace.packageJson.devDependencies,
    };

    for (const [name, rawVersion] of Object.entries(allDeps)) {
      const version = String(rawVersion);
      let entry = deps.get(name);
      if (!entry) {
        entry = { version: "", versions: [], workspaces: [], hasConflict: false };
        deps.set(name, entry);
      }
      if (!entry.workspaces.includes(workspace.name)) entry.workspaces.push(workspace.name);
      if (!entry.versions.includes(version)) entry.versions.push(version);
      entry.version = entry.versions.join(", ");
      entry.hasConflict = entry.versions.filter((v) => !v.startsWith("workspace:")).length > 1;
    }
  }

  return deps;
}

export function formatMonorepoSummary(monorepo: MonorepoInfo): string {
  if (monorepo.type === "none") {
    return "Single package (not a monorepo)";
  }

  const n = monorepo.workspaces.length;
  return `${monorepo.type} with ${n} package${n === 1 ? "" : "s"}`;
}
