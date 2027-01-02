/**
 * npm-workspace quirks that make `npm outdated` lie.
 *
 * 1. In a workspace that is not installed yet (a fresh clone, or only `package-lock.json`
 *    committed), `npm outdated --json` prints `{}` and exits 0, at the root and in every workspace
 *    package: npm resolves packages through the root's `node_modules` (and its `<name>` links),
 *    which do not exist yet. That read as "everything up to
 *    date". The caller falls back to a registry comparison instead.
 * 2. A dependency that names a sibling workspace is linked by npm, not installed from the registry.
 *    `npm outdated` still compares it with whatever unrelated registry package has that name and
 *    reported e.g. `ui: 1.0.0 -> 0.2.5` (a downgrade to someone else's package) as a major upgrade.
 */
import { existsSync, lstatSync, readFileSync } from "fs";
import path from "path";
import semver from "semver";
import { findWorkspaceRoot } from "./monorepo.js";
import { readDeclaredRanges } from "./locked-versions.js";

export type NpmWorkspaceContext = {
  /** Workspace root directory. */
  root: string;
  /** True when `cwd` is the workspace root itself. */
  isRoot: boolean;
  /** This package's name ("" when unnamed). */
  name: string;
  /** False when `npm outdated` would see nothing: no `<root>/node_modules` (root) or no `<root>/node_modules/<name>` link (package). */
  installed: boolean;
  /** Dependencies of `cwd` that npm links to a sibling workspace instead of installing from the registry. */
  linkedSiblings: Set<string>;
  /** Workspace package.json files npm will choke on (npm then fails with an unrelated-looking error). */
  invalidWorkspaces: Array<{ path: string; reason: string }>;
};

export function packageName(dir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8").replace(/^﻿/, "")) as {
      name?: unknown;
    };
    return typeof pkg.name === "string" ? pkg.name : "";
  } catch {
    return "";
  }
}

function linkExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when npm links `spec` to a workspace at `version` rather than installing from the registry:
 * `workspace:` / `file:` / `link:` specs, and any semver range (`*` included) the workspace's
 * version satisfies, which is what npm's arborist does.
 */
export function specLinksToWorkspace(spec: string, version: string | undefined): boolean {
  const s = spec.trim();
  if (/^(workspace|file|link):/.test(s)) return true;
  if (s === "" || s === "*" || s === "latest") return true;
  const v = version && semver.valid(version);
  if (!v) return false;
  const range = semver.validRange(s);
  return !!range && semver.satisfies(v, range, { includePrerelease: true });
}

/**
 * Workspace context for `cwd` when it is the root of, or a package inside, an npm-style workspace;
 * null for a standalone project (or one whose workspace config cannot be read).
 */
export function npmWorkspaceContext(cwd: string): NpmWorkspaceContext | null {
  let info: ReturnType<typeof findWorkspaceRoot>;
  try {
    info = findWorkspaceRoot(cwd);
  } catch {
    return null;
  }
  if (!info || info.workspaces.length === 0) return null;
  const self = path.resolve(cwd);
  const isRoot = path.resolve(info.root) === self;
  const name = packageName(cwd);

  const siblings = new Map<string, string | undefined>();
  for (const ws of info.workspaces) {
    if (path.resolve(ws.path) === self) continue;
    const wsName = typeof ws.packageJson?.name === "string" && ws.packageJson.name ? ws.packageJson.name : null;
    if (wsName) siblings.set(wsName, typeof ws.packageJson.version === "string" ? ws.packageJson.version : undefined);
  }
  const linkedSiblings = new Set<string>();
  for (const [dep, spec] of readDeclaredRanges(cwd)) {
    if (siblings.has(dep) && specLinksToWorkspace(spec, siblings.get(dep))) linkedSiblings.add(dep);
  }

  // The root of an uninstalled workspace gets `{}` too, so it needs node_modules; a workspace
  // package needs its link in the root's node_modules.
  const installed = isRoot
    ? existsSync(path.join(info.root, "node_modules"))
    : !name || linkExists(path.join(info.root, "node_modules", ...name.split("/")));
  return { root: info.root, isRoot, name, installed, linkedSiblings, invalidWorkspaces: info.invalidWorkspaces ?? [] };
}
