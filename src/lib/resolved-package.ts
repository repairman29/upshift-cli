/**
 * What a project actually resolves a direct dependency to: the installed copy (own or hoisted
 * `node_modules`), else the lockfile, else the floor of the declared range.
 */
import { readFileSync } from "fs";
import path from "path";
import { readLockedVersions, versionFromRange } from "./locked-versions.js";
import { findLockfileRoot, findWorkspaceRoot } from "./monorepo.js";

export type InstalledManifest = {
  version?: string;
  license?: unknown;
  repository?: unknown;
  bugs?: unknown;
};

export type ResolvedPackage = {
  version: string;
  source: "installed" | "lockfile" | "range";
  /** The installed package.json, when there is one. */
  manifest: InstalledManifest | null;
  /** The license package-lock.json records, for packages that are not installed. */
  lockedLicense?: string;
};

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Returns a lookup for `cwd`. The lockfile is read once, and only if something is not installed. */
export function createPackageResolver(cwd: string): (name: string, range: string) => ResolvedPackage {
  const lockRoot = findLockfileRoot(cwd);
  const workspaceRoot = findWorkspaceRoot(cwd)?.root;
  const roots = [...new Set([cwd, lockRoot.dir, ...(workspaceRoot ? [workspaceRoot] : [])])];
  const importer = path.relative(lockRoot.dir, cwd).split(path.sep).join("/");

  let versions: Map<string, string> | undefined;
  let npmPackages: Record<string, { license?: unknown } | undefined> | undefined;

  const lockedLicense = (name: string): string | undefined => {
    if (lockRoot.lockfile !== "package-lock.json" && lockRoot.lockfile !== "npm-shrinkwrap.json") return undefined;
    npmPackages ??=
      readJson<{ packages?: typeof npmPackages }>(path.join(lockRoot.dir, lockRoot.lockfile))?.packages ?? {};
    // A workspace's own node_modules entry wins over the hoisted one.
    const entry =
      (importer ? npmPackages[`${importer}/node_modules/${name}`] : undefined) ?? npmPackages[`node_modules/${name}`];
    return typeof entry?.license === "string" ? entry.license : undefined;
  };

  return (name, range) => {
    for (const root of roots) {
      const manifest = readJson<InstalledManifest>(path.join(root, "node_modules", name, "package.json"));
      if (typeof manifest?.version === "string") return { version: manifest.version, source: "installed", manifest };
    }
    versions ??= readLockedVersions(cwd);
    const locked = versions.get(name);
    if (locked) return { version: locked, source: "lockfile", manifest: null, lockedLicense: lockedLicense(name) };
    return { version: versionFromRange(range) ?? range.trim(), source: "range", manifest: null };
  };
}
