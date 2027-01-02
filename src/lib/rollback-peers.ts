/**
 * Peer-consistency checks for rollback.
 *
 * Upgrading peer-coupled packages one at a time (`upgrade react`, then `upgrade react-dom`) creates
 * one backup per step. The newest backup is the in-between state (react@19 + react-dom@18), which
 * `npm install` refuses with ERESOLVE. Before restoring a backup, rollback reads the npm lockfile
 * stored in it and checks every locked package's peerDependencies against the locked versions, so it
 * can go back to the newest backup that is consistent instead of leaving a tree that won't install.
 */

import { existsSync, readFileSync } from "fs";
import path from "path";
import semver from "semver";
import type { PeerConflict } from "./peer-deps.js";
import { readManifest } from "./backup.js";

type LockPackage = {
  version?: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  link?: boolean;
  /** Lockfile entries carry many other fields (resolved, integrity, dependencies, name, ...). */
  [field: string]: unknown;
};

export type NpmLockfile = { lockfileVersion?: number; packages?: Record<string, LockPackage> };

const NPM_LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json"]);

/** Name of the package at a lockfile `packages` key, e.g. "node_modules/a/node_modules/@s/b" → "@s/b". */
function nameFromKey(key: string): string | null {
  const idx = key.lastIndexOf("node_modules/");
  if (idx === -1) return null;
  return key.slice(idx + "node_modules/".length) || null;
}

/** Resolve `peer` from the package at `fromKey` the way Node does: nearest node_modules walking up. */
function resolveFrom(packages: Record<string, LockPackage>, fromKey: string, peer: string): LockPackage | null {
  let dir = fromKey;
  for (;;) {
    const candidate = dir ? `${dir}/node_modules/${peer}` : `node_modules/${peer}`;
    if (packages[candidate]) return packages[candidate];
    if (!dir) return null;
    const idx = dir.lastIndexOf("/node_modules/");
    dir = idx === -1 ? "" : dir.slice(0, idx);
  }
}

/** False only for a real mismatch: a git/file/alias version or an unparsable range can't be judged, so don't block. */
export function satisfies(version: string, range: string): boolean {
  if (!semver.valid(version) || semver.validRange(range) === null) return true;
  return semver.satisfies(version, range, { includePrerelease: true });
}

/**
 * Peer requirements in an npm lockfile (v2/v3 `packages` map) that the locked versions don't satisfy.
 * Missing peers are ignored (npm 7+ installs them); only version mismatches are reported.
 */
export function findLockfilePeerConflicts(lock: NpmLockfile): PeerConflict[] {
  const packages = lock.packages;
  if (!packages || typeof packages !== "object") return [];
  const conflicts: PeerConflict[] = [];
  for (const [key, pkg] of Object.entries(packages)) {
    if (!key || !pkg || pkg.link || !pkg.peerDependencies) continue;
    const name = nameFromKey(key);
    if (!name) continue;
    for (const [peer, range] of Object.entries(pkg.peerDependencies)) {
      const found = resolveFrom(packages, key, peer);
      if (!found?.version) continue;
      if (!satisfies(found.version, range)) {
        conflicts.push({
          peer,
          required: range,
          found: found.version,
          requiredBy: name,
          requiredByVersion: pkg.version,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Peers that a workspace package gets in a different version than its own dependencies do.
 *
 * Inside a workspace npm does not refuse an upgrade that breaks a hoisted package's peer range: it installs
 * the new version in `packages/a/node_modules` and leaves the old one at the root for the package that needs
 * it. Every range is then satisfied, but the app and its dependency load two different copies (two Reacts).
 * npm accepts such a tree, so this is not part of {@link findLockfilePeerConflicts}.
 */
export function findSplitWorkspacePeers(lock: NpmLockfile): PeerConflict[] {
  const packages = lock.packages;
  if (!packages || typeof packages !== "object") return [];
  const conflicts: PeerConflict[] = [];
  for (const [key, workspace] of Object.entries(packages)) {
    if (!key || !workspace || workspace.link || nameFromKey(key)) continue;
    const declared = {
      ...(workspace.optionalDependencies as object | undefined),
      ...(workspace.devDependencies as object | undefined),
      ...(workspace.dependencies as object | undefined),
    };
    for (const name of Object.keys(declared)) {
      const pkg = resolveFrom(packages, key, name);
      for (const [peer, range] of Object.entries(pkg?.peerDependencies ?? {})) {
        const found = peer in declared ? resolveFrom(packages, key, peer)?.version : undefined;
        if (!found || satisfies(found, range)) continue;
        conflicts.push({ peer, required: range, found, requiredBy: name, requiredByVersion: pkg?.version });
      }
    }
  }
  return conflicts;
}

/**
 * Peer conflicts the tree would have if `backupDir` were restored, read from the npm lockfile stored
 * in the backup. Returns [] when the backup holds no npm lockfile (yarn/pnpm/legacy/other ecosystems).
 */
export function backupPeerConflicts(backupDir: string): PeerConflict[] {
  const manifest = readManifest(backupDir);
  let lockPath: string | null = null;
  if (manifest) {
    const entry = manifest.entries.find((e) => e.stored && NPM_LOCKFILES.has(path.posix.basename(e.path)));
    if (entry?.stored) lockPath = path.join(backupDir, entry.stored);
  } else {
    for (const f of NPM_LOCKFILES) {
      if (existsSync(path.join(backupDir, f))) {
        lockPath = path.join(backupDir, f);
        break;
      }
    }
  }
  if (!lockPath || !existsSync(lockPath)) return [];
  try {
    return findLockfilePeerConflicts(JSON.parse(readFileSync(lockPath, "utf8")) as NpmLockfile);
  } catch {
    return [];
  }
}

export function formatPeerConflict(c: PeerConflict): string {
  const by = c.requiredBy ? `${c.requiredBy}${c.requiredByVersion ? `@${c.requiredByVersion}` : ""} needs ` : "";
  return `${by}${c.peer}@${c.required}, but ${c.peer}@${c.found ?? "?"} is locked`;
}

/**
 * Starting at `backups[start]` (newest first), the index of the first backup whose restored tree
 * is peer-consistent, or null if none is. `start` itself is returned when it is already consistent.
 */
export function findConsistentBackup(backupDirs: string[], start: number): number | null {
  for (let i = start; i < backupDirs.length; i++) {
    if (backupPeerConflicts(backupDirs[i]).length === 0) return i;
  }
  return null;
}
